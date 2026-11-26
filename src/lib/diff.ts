const SENSITIVE = /password|secret|token|Hash$|^codeHash$|answerHash/i

export type DiffEntry = { path: string; before: unknown; after: unknown }

const isObjectId = (v: unknown) => !!v && typeof v === 'object' && typeof (v as any).toHexString === 'function'

function flatten(value: unknown, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !isObjectId(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__v' || k === '_id' || k === 'updatedAt' || k === 'createdAt') continue
      flatten(v, prefix ? `${prefix}.${k}` : k, out)
    }
    return out
  }
  out[prefix] = value instanceof Date ? value.toISOString() : isObjectId(value) ? String(value) : value
  return out
}

/** Strip sensitive fields (password hashes, tokens) from an audit snapshot and make it plain JSON. */
export function redact<T>(value: T): T {
  if (value === null || value === undefined) return value
  if (value instanceof Date) return value.toISOString() as T
  if (isObjectId(value)) return String(value) as T
  if (Array.isArray(value)) return value.map(redact) as T
  if (typeof value === 'object') {
    const src = typeof (value as any).toObject === 'function' ? (value as any).toObject() : value
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
      if (k === '__v') continue
      out[k] = SENSITIVE.test(k) ? '[redacted]' : redact(v)
    }
    return out as T
  }
  return value
}

/** Field-level diff between two plain objects (arrays compared as a whole). */
export function diff(before: unknown, after: unknown): DiffEntry[] {
  const a = flatten(redact(before ?? {}))
  const b = flatten(redact(after ?? {}))
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  const out: DiffEntry[] = []
  for (const k of keys) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push({ path: k, before: a[k], after: b[k] })
  }
  return out
}
