import type { NextFunction, Request, Response } from 'express'
import { getContext, runWithContext } from '../lib/context.js'
import { logger } from '../lib/logger.js'
import { auditRequest } from '../modules/audit/service.js'

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Every mutating request leaves an audit entry. Services write rich entity entries (before/after diff);
 * when a request finishes without one — or fails (denied, invalid, rolled back) — a request-level entry
 * is written here.
 */
export function auditMutations(req: Request, res: Response, next: NextFunction) {
  if (!MUTATING.has(req.method)) return next()
  const ctx = getContext()
  res.on('finish', () => {
    if (ctx?.auditWritten && res.statusCode < 400) return
    const path = (req.originalUrl ?? req.url).split('?')[0] ?? ''
    const write = () => auditRequest({ method: req.method, path, statusCode: res.statusCode }).catch((err) => logger.error({ err }, 'request audit failed'))
    if (ctx) void runWithContext(ctx, write)
    else void write()
  })
  next()
}
