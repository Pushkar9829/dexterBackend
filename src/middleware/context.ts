import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { runWithContext } from '../lib/context.js'

/** Assigns a request id (honours a sane incoming X-Request-Id) and opens the async request context. */
export function requestContext(req: Request, res: Response, next: NextFunction) {
  const incoming = req.header('x-request-id')
  const requestId = incoming && /^[A-Za-z0-9._-]{8,80}$/.test(incoming) ? incoming : randomUUID()
  res.setHeader('X-Request-Id', requestId)
  ;(req as any).id = requestId
  const deviceId = req.header('x-device-id')?.slice(0, 120)
  runWithContext({ requestId, ip: req.ip, userAgent: req.header('user-agent')?.slice(0, 300), deviceId }, () => next())
}
