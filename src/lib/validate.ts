import type { NextFunction, Request, Response } from 'express'
import { z, type ZodTypeAny } from 'zod'
import { badRequest } from './errors.js'

type Schemas = { body?: ZodTypeAny; query?: ZodTypeAny; params?: ZodTypeAny }

declare module 'express-serve-static-core' {
  interface Request {
    /** Parsed + validated input (Express 5 makes req.query read-only, so parsed values live here). */
    valid: { body: any; query: any; params: any }
  }
}

/** zod request validation; parsed values are placed on req.valid.{body,query,params}. */
export function validate(schemas: Schemas) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const out: Request['valid'] = { body: req.body, query: req.query, params: req.params }
    const issues: { location: string; path: string; message: string }[] = []
    for (const key of ['params', 'query', 'body'] as const) {
      const schema = schemas[key]
      if (!schema) continue
      const r = schema.safeParse(key === 'body' ? (req.body ?? {}) : req[key])
      if (r.success) out[key] = r.data
      else r.error.issues.forEach((i) => issues.push({ location: key, path: i.path.join('.'), message: i.message }))
    }
    if (issues.length) return next(badRequest('Request validation failed', issues, 'VALIDATION_ERROR'))
    req.valid = out
    next()
  }
}

export const zId = z.string().trim().min(1).max(64)
export const zIsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}/, 'Expected an ISO date (YYYY-MM-DD)')

const IST_MS = 330 * 60_000
/**
 * Date-time accepted as ISO with an explicit offset ("…Z", "…+05:30") OR an IST wall-clock time without offset
 * ("YYYY-MM-DDTHH:mm" / "…:ss"), which is interpreted as Asia/Kolkata. Normalised to a UTC Date.
 */
export const zIstDateTime = z
  .string()
  .trim()
  .max(40)
  .transform((v, ctx) => {
    const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/.exec(v)
    if (local) {
      const [, y, mo, d, h, mi, se] = local.map(Number) as number[]
      const ms = Date.UTC(y!, mo! - 1, d!, h!, mi!, se || 0) - IST_MS
      const back = new Date(ms + IST_MS)
      if (h! > 23 || mi! > 59 || (se || 0) > 59 || back.getUTCDate() !== d || back.getUTCMonth() !== mo! - 1) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid date-time' })
        return z.NEVER
      }
      return new Date(ms)
    }
    if (!z.string().datetime({ offset: true }).safeParse(v).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected an ISO date-time with offset (e.g. 2026-11-20T09:30:00+05:30) or IST local YYYY-MM-DDTHH:mm' })
      return z.NEVER
    }
    return new Date(v)
  })
/** IST calendar day (YYYY-MM-DD) of an instant. */
export const istDayOf = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10)
