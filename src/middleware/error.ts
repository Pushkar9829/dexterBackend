import type { NextFunction, Request, Response } from 'express'
import mongoose from 'mongoose'
import multer from 'multer'
import { AppError } from '../lib/errors.js'
import { logger } from '../lib/logger.js'
import { isProd } from '../config/env.js'

export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json({ error: { code: 'ROUTE_NOT_FOUND', message: `No route for ${req.method} ${req.path}` } })
}

/** Central error handler: every error becomes {error:{code,message,details}}. */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  let status = 500
  let code = 'INTERNAL_ERROR'
  let message = 'Something went wrong'
  let details: unknown
  if (err instanceof AppError) {
    ;({ status, code, message, details } = err)
  } else if (err instanceof multer.MulterError) {
    status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400
    code = err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR'
    message = err.message
  } else if (err instanceof mongoose.Error.ValidationError) {
    status = 400
    code = 'VALIDATION_ERROR'
    message = 'Validation failed'
    details = Object.values(err.errors).map((e) => ({ path: e.path, message: e.message }))
  } else if (err instanceof mongoose.Error.CastError) {
    status = 400
    code = 'BAD_ID'
    message = `Invalid value for ${err.path}`
  } else if ((err as any)?.code === 11000) {
    status = 409
    code = 'DUPLICATE'
    message = 'A record with the same unique value already exists'
    details = (err as any).keyValue
  } else if ((err as any)?.type === 'entity.parse.failed') {
    status = 400
    code = 'INVALID_JSON'
    message = 'Malformed JSON body'
  } else if ((err as any)?.type === 'entity.too.large') {
    status = 413
    code = 'PAYLOAD_TOO_LARGE'
    message = 'Request body too large'
  }
  if (status >= 500) logger.error({ err, requestId: (req as any).id }, 'unhandled error')
  else logger.debug({ code, status }, 'request failed')
  if (status >= 500 && !isProd && err instanceof Error) details = { name: err.name, message: err.message }
  res.status(status).json({ error: { code, message, ...(details !== undefined ? { details } : {}) } })
}
