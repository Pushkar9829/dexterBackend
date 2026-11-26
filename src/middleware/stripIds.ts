import type { NextFunction, Request, Response } from 'express'

const BUSINESS_KEY = /^(?:[a-z][A-Za-z]*(?:Id|No)|code)$/
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)

/** Removes Mongo `_id` from every plain object that carries its own business id (e.g. `cbId`, `dakId`, `claimNo`, `code`). */
export function stripBusinessIds(v: unknown, depth = 0): unknown {
  if (depth > 6) return v
  if (Array.isArray(v)) return v.map((x) => stripBusinessIds(x, depth + 1))
  if (!isPlain(v)) return v
  const hasBusinessId = Object.entries(v).some(([k, x]) => k !== '_id' && BUSINESS_KEY.test(k) && typeof x === 'string' && x.length > 0)
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    if (k === '_id' && hasBusinessId) continue
    out[k] = stripBusinessIds(x, depth + 1)
  }
  return out
}

/** Mutation responses (POST / PUT / PATCH / DELETE) never leak Mongo `_id` where a business id exists. */
export function stripMutationIds(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD') return next()
  const json = res.json.bind(res)
  res.json = (body?: unknown) => json(stripBusinessIds(body))
  next()
}
