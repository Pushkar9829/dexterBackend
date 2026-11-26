import { inject } from 'vitest'

// Must run before any src module is imported (env is validated at import time).
const base = inject('mongoUri')
const db = `dexter_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
const u = new URL(base)
u.pathname = `/${db}`
Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGO_URI: u.toString(),
  JWT_ACCESS_SECRET: 'test-secret-test-secret-test-secret-123456',
  OTP_PEPPER: 'test-pepper-test-pepper-1234',
  EXPOSE_DEV_OTP: 'true',
  BCRYPT_ROUNDS: '4',
  JOBS_ENABLED: 'false',
  AUTH_RATE_LIMIT_MAX: '100000',
  AUTH_IDENTITY_RATE_LIMIT_MAX: '100000',
  UPLOAD_DIR: '.data/test-uploads',
  LOG_LEVEL: 'silent',
})
