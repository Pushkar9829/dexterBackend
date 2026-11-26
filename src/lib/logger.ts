import pino from 'pino'
import { env, isTest } from '../config/env.js'

export const logger = pino({
  level: isTest ? 'silent' : env.LOG_LEVEL,
  base: { app: 'dexter-erp' },
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.newPassword', '*.currentPassword', '*.refreshToken'],
    censor: '[redacted]',
  },
})
