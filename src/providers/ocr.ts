// OCR provider (Operations B): extracts candidate fields from WLA statements, TDS letters and chargeback files.
// Extraction is only ever a SUGGESTION — every value is confirmed by a human before it is stored as fact.
import { AnalyzeDocumentCommand, TextractClient } from '@aws-sdk/client-textract'
import { env, type Env } from '../config/env.js'
import { logger } from '../lib/logger.js'

export type OcrKind = 'wla' | 'tds' | 'chargeback'
export type OcrInput = { kind: OcrKind; fileName: string; mimeType?: string; data?: Buffer }
export type OcrResult = { provider: string; fields: Record<string, string>; confidence: number; text?: string; requiresConfirmation: true; notes: string[] }

export interface OcrProvider {
  readonly name: string
  extract(input: OcrInput): Promise<OcrResult>
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** Rules applied to the file name and (for text-like files) its content. */
export function extractFields(kind: OcrKind, source: string): Record<string, string> {
  const f: Record<string, string> = {}
  const s = source.replace(/_/g, ' ')
  const ym = /\b(20\d{2})[-. ](0[1-9]|1[0-2])\b/.exec(s)
  const my = new RegExp(`\\b(${MONTHS.join('|')})[a-z]*[-. ]?(20\\d{2})\\b`, 'i').exec(s)
  if (ym) f.period = `${ym[1]}-${ym[2]}`
  else if (my) f.period = `${my[2]}-${String(MONTHS.indexOf(my[1]!.toLowerCase().slice(0, 3)) + 1).padStart(2, '0')}`
  const fy = /\b(?:FY\s*)?(20\d{2})[-/](\d{2})\b/i.exec(s)
  if (fy && Number(fy[2]) === (Number(fy[1]) + 1) % 100) f.fy = `${fy[1]}-${fy[2]}`
  const q = /\bQ([1-4])\b/i.exec(s)
  if (q) f.quarter = `Q${q[1]}`
  else if (/\bannual\b/i.test(s)) f.quarter = 'Annual'
  if (/16A/i.test(s)) f.docType = 'TDS Certificate (Form 16A)'
  const acc = /\b(?:a\/?c|account)\s*(?:no\.?|number)?\s*[:#-]?\s*[X*]*(\d{4,})\b/i.exec(s)
  if (acc) f.accountLast4 = acc[1]!.slice(-4)
  const atm = /\b(?:ATM|Terminal)\s*(?:ID|No\.?)?\s*[:#-]?\s*([A-Z]{2,}[A-Z0-9-]{3,})/i.exec(s) ?? /\b(DX[A-Z]{2}\d{4,6}|DX-[A-Z]{2}-\d{4,6})\b/.exec(s)
  if (atm) f.atmId = atm[1]!.toUpperCase()
  const fr = /\b(FR-[A-Z]{2}-\d{5})\b/i.exec(s)
  if (fr) f.frId = fr[1]!.toUpperCase()
  const amt = /\b(?:TDS|Amount|Amt)\s*(?:\((?:Rs\.?|INR|₹)\))?\s*[:#-]?\s*(?:Rs\.?|INR|₹)?\s*([\d,]+(?:\.\d{1,2})?)/i.exec(s)
  if (amt) f.amount = amt[1]!.replace(/,/g, '')
  if (kind === 'chargeback') {
    const rrn = /\bRRN\s*(?:No\.?)?\s*[:#-]?\s*(\d{12})\b/i.exec(s)
    if (rrn) f.rrn = rrn[1]!
  }
  return f
}

/** Development OCR: file-name heuristics + plain-text scan (no image OCR). */
export class DevOcrProvider implements OcrProvider {
  readonly name = 'dev-heuristic'
  async extract(input: OcrInput): Promise<OcrResult> {
    const textLike = input.data && (/\.(csv|txt|eml)$/i.test(input.fileName) || input.mimeType?.startsWith('text/'))
    const text = textLike ? input.data!.toString('utf8').slice(0, 20_000) : ''
    const fields = { ...extractFields(input.kind, input.fileName), ...(text ? extractFields(input.kind, text) : {}) }
    const n = Object.keys(fields).length
    return {
      provider: this.name,
      fields,
      confidence: n ? Math.min(0.9, 0.3 + n * 0.12) : 0,
      text: text || undefined,
      requiresConfirmation: true,
      notes: ['Development OCR — values are parsed placeholders from the file name / text and MUST be confirmed by a person.'],
    }
  }
}

type TxBlock = { Id?: string; BlockType?: string; Text?: string; Confidence?: number; EntityTypes?: string[]; Relationships?: { Type?: string; Ids?: string[] }[] }
/** Minimal client shape (TextractClient satisfies it; unit tests pass a fake). */
export type TextractLikeClient = { send(cmd: AnalyzeDocumentCommand): Promise<{ Blocks?: TxBlock[] }> }

/** Textract blocks → plain text lines + "Key: Value" lines from FORMS key/value pairs. */
export function textractToText(blocks: TxBlock[]): { lines: string[]; pairs: [string, string][]; confidence: number } {
  const byId = new Map(blocks.filter((b) => b.Id).map((b) => [b.Id!, b]))
  const words = (b?: TxBlock) =>
    (b?.Relationships ?? [])
      .filter((r) => r.Type === 'CHILD')
      .flatMap((r) => r.Ids ?? [])
      .map((id) => byId.get(id))
      .map((w) => (w?.BlockType === 'WORD' ? (w.Text ?? '') : ''))
      .filter(Boolean)
      .join(' ')
  const lineBlocks = blocks.filter((b) => b.BlockType === 'LINE')
  const lines = lineBlocks.map((b) => b.Text ?? '').filter(Boolean)
  const pairs: [string, string][] = []
  for (const k of blocks.filter((b) => b.BlockType === 'KEY_VALUE_SET' && b.EntityTypes?.includes('KEY'))) {
    const valueId = k.Relationships?.find((r) => r.Type === 'VALUE')?.Ids?.[0]
    const key = words(k).replace(/[:\s]+$/, '')
    const val = words(byId.get(valueId ?? ''))
    if (key && val) pairs.push([key, val])
  }
  const confidence = lineBlocks.length ? lineBlocks.reduce((a, b) => a + (b.Confidence ?? 0), 0) / lineBlocks.length / 100 : 0
  return { lines, pairs, confidence }
}

const TEXTRACT_TYPES = new Set(['image/png', 'image/jpeg', 'application/pdf', 'image/tiff'])

/**
 * AWS Textract (AnalyzeDocument, FORMS) for scanned PDFs / images (synchronous API: single-page PDF / TIFF, PNG,
 * JPEG, ≤ 10 MB). Text files and anything Textract cannot read synchronously fall back to the development parser.
 * Results remain suggestions — every value is confirmed by a person.
 */
export class TextractOcrProvider implements OcrProvider {
  readonly name = 'aws-textract'
  private readonly client: TextractLikeClient
  private readonly fallback = new DevOcrProvider()
  constructor(region: string, client?: TextractLikeClient) {
    this.client = client ?? new TextractClient({ region })
  }
  async extract(input: OcrInput): Promise<OcrResult> {
    if (!input.data || !TEXTRACT_TYPES.has(input.mimeType ?? '') || input.data.length > 10 * 1024 * 1024) return this.fallback.extract(input)
    try {
      const out = await this.client.send(new AnalyzeDocumentCommand({ Document: { Bytes: input.data }, FeatureTypes: ['FORMS'] }))
      const { lines, pairs, confidence } = textractToText(out.Blocks ?? [])
      const text = [...lines, ...pairs.map(([k, v]) => `${k}: ${v}`)].join('\n')
      const fields = { ...extractFields(input.kind, input.fileName), ...extractFields(input.kind, text) }
      return {
        provider: this.name,
        fields,
        confidence: Object.keys(fields).length ? Math.round(Math.min(0.95, confidence) * 100) / 100 : 0,
        text: text.slice(0, 20_000) || undefined,
        requiresConfirmation: true,
        notes: ['Extracted by AWS Textract — confirm every value against the document before saving.'],
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message, fileName: input.fileName }, 'Textract failed; using the development parser')
      const r = await this.fallback.extract(input)
      return { ...r, notes: [`Textract could not read this document (${(err as Error).name}); fell back to file-name parsing.`, ...r.notes] }
    }
  }
}

/** OCR_PROVIDER → implementation (development parser stays the default). */
export function selectOcrProvider(e: Env = env): OcrProvider {
  return e.OCR_PROVIDER === 'textract' ? new TextractOcrProvider(e.TEXTRACT_REGION ?? e.AWS_REGION) : new DevOcrProvider()
}

let current: OcrProvider | undefined
export const ocrProvider = () => (current ??= selectOcrProvider())
export function setOcrProvider(p: OcrProvider) {
  current = p
}
