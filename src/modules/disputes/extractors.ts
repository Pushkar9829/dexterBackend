// Pluggable chargeback extraction (Operations spec §11.2 steps 1-2). The bank / NPCI email or file is turned into a
// DRAFT that a CRM user always verifies. The default extractor reads the fields with text patterns; another extractor
// (an AI model, a bank-specific parser) can be registered with setChargebackExtractor() without touching the workflow.
// Each draft records which extractor (name + version) produced it.

export type ExtractKey = 'atmId' | 'rrn' | 'amount' | 'txnDate' | 'txnTime' | 'reason' | 'cardNumber' | 'caseRef'
export type Extracted = Partial<Record<ExtractKey, string>> & Record<string, string>

export interface ChargebackExtractor {
  readonly name: string
  readonly version: string
  /** Free text: an email body or a .txt notice. */
  fromText(text: string): Promise<Extracted> | Extracted
  /** One spreadsheet row keyed by normalised header. */
  fromRow(row: Record<string, string>): Promise<Extracted> | Extracted
}

const RX: Record<ExtractKey, RegExp[]> = {
  atmId: [/\b(?:ATM|Terminal)\s*(?:ID|No\.?|Number)?\s*[:#-]?\s*([A-Z]{2,}[A-Z0-9-]{3,})/i, /\b(DX[A-Z]{2}\d{4,6}|DX-[A-Z]{2}-\d{4,6})\b/],
  rrn: [/\bRRN\s*(?:No\.?|Number)?\s*[:#-]?\s*(\d{12})\b/i, /\b(\d{12})\b/],
  amount: [/\b(?:Dispute\s*Amount|Disputed\s*Amount|Chargeback\s*Amount|Txn\s*Amount|Transaction\s*Amount|Amount|Amt)\s*(?:\((?:Rs\.?|INR|₹)\))?\s*[:#-]?\s*(?:Rs\.?|INR|₹)?\s*([\d,]+(?:\.\d{1,2})?)/i],
  txnDate: [/\b(?:Txn|Transaction)?\s*Date\s*(?:of\s*Txn)?\s*[:#-]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})/i],
  txnTime: [/\b(?:Txn|Transaction)?\s*Time\s*[:#-]?\s*(\d{1,2}:\d{2}(?::\d{2})?)/i],
  reason: [/\b(?:Dispute\s*Reason|Reason\s*Code|Reason|Error\s*Description|Nature\s*of\s*Dispute)\s*[:#-]\s*(.+)/i],
  cardNumber: [/\bCard\s*(?:No\.?|Number)?\s*[:#-]?\s*([0-9Xx*]{4,}[0-9Xx* ]{2,}[0-9]{2,4})/i],
  caseRef: [/\b(?:Case|Complaint|Dispute|Ticket)\s*(?:No\.?|ID|Number|Ref)\s*[:#-]?\s*([A-Z0-9/-]{4,})/i],
}
const COLS: Record<ExtractKey, RegExp> = { atmId: /atm|terminal/, rrn: /rrn|retrieval/, amount: /amount|amt/, txnDate: /date/, txnTime: /time/, reason: /reason|error|description|nature/, cardNumber: /card|pan/, caseRef: /case|ref|ticket|complaint/ }

/** Default: fixed text patterns (deterministic, runs locally, no data leaves the server). */
export const patternExtractor: ChargebackExtractor = {
  name: 'pattern',
  version: 'pattern v1',
  fromText(text) {
    const out: Extracted = {}
    for (const k of Object.keys(RX) as ExtractKey[])
      for (const rx of RX[k]) {
        const m = rx.exec(text)
        if (m?.[1]) {
          out[k] = k === 'atmId' ? m[1].trim().toUpperCase() : k === 'reason' ? m[1].trim().slice(0, 160) : m[1].trim()
          break
        }
      }
    return out
  },
  fromRow(row) {
    const out: Extracted = {}
    const heads = Object.keys(row)
    for (const k of Object.keys(COLS) as ExtractKey[]) {
      const h = k === 'amount' ? (heads.find((x) => /dispute.*(amount|amt)/.test(x)) ?? heads.find((x) => COLS.amount.test(x))) : heads.find((x) => COLS[k].test(x) && !(k === 'txnDate' && /time/.test(x)))
      if (h && row[h]) out[k] = row[h]!.trim()
    }
    return out
  },
}

let current: ChargebackExtractor = patternExtractor
export const chargebackExtractor = () => current
/** Swap the extractor (an AI-backed one, a bank-specific parser); pass nothing to restore the pattern extractor. */
export function setChargebackExtractor(x?: ChargebackExtractor) {
  current = x ?? patternExtractor
}

// ── Raw email (.eml, RFC 822) parsing — enough for bank / NPCI notices: headers + the text body ──
export type ParsedEmail = { messageId: string; from: string; subject: string; date?: Date; text: string }

const unfold = (h: string) => h.replace(/\r?\n[ \t]+/g, ' ')
function headersOf(block: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of unfold(block).split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] ??= line.slice(i + 1).trim()
  }
  return out
}
function decodeQp(s: string) {
  return Buffer.from(s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8')
}
function decodeBody(body: string, enc = '') {
  const e = enc.toLowerCase()
  if (e === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
  if (e === 'quoted-printable') return decodeQp(body)
  return body
}
const stripHtml = (h: string) => h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/p>|<\/tr>|<\/div>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ')
function decodeWord(v: string) {
  return v.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_m, _cs: string, kind: string, txt: string) => (kind.toUpperCase() === 'B' ? Buffer.from(txt, 'base64').toString('utf8') : decodeQp(txt.replace(/_/g, ' '))))
}

/** Text of a MIME entity: text/plain preferred, else text/html stripped; recurses into multipart bodies. */
function textOf(headers: Record<string, string>, body: string, depth = 0): { plain?: string; html?: string } {
  const ct = headers['content-type'] ?? 'text/plain'
  const boundary = /boundary="?([^";]+)"?/i.exec(ct)?.[1]
  if (/^multipart\//i.test(ct) && boundary && depth < 5) {
    const out: { plain?: string; html?: string } = {}
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith('--')) break
      const sep = part.search(/\r?\n\r?\n/)
      if (sep < 0) continue
      const h = headersOf(part.slice(0, sep).replace(/^\r?\n/, ''))
      if (/attachment/i.test(h['content-disposition'] ?? '')) continue
      const sub = textOf(h, part.slice(sep).replace(/^\r?\n\r?\n/, ''), depth + 1)
      out.plain ??= sub.plain
      out.html ??= sub.html
    }
    return out
  }
  const decoded = decodeBody(body, headers['content-transfer-encoding'])
  return /text\/html/i.test(ct) ? { html: decoded } : { plain: decoded }
}

export function parseEml(raw: string): ParsedEmail {
  const sep = raw.search(/\r?\n\r?\n/)
  const head = sep >= 0 ? raw.slice(0, sep) : raw
  const body = sep >= 0 ? raw.slice(sep).replace(/^\r?\n\r?\n/, '') : ''
  const h = headersOf(head)
  const t = textOf(h, body)
  const text = (t.plain ?? (t.html ? stripHtml(t.html) : '')).trim()
  const date = h.date ? new Date(h.date) : undefined
  return { messageId: (h['message-id'] ?? '').replace(/[<>]/g, '').trim(), from: decodeWord(h.from ?? ''), subject: decodeWord(h.subject ?? ''), date: date && !Number.isNaN(date.getTime()) ? date : undefined, text }
}
