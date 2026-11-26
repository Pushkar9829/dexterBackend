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
