import { z } from 'zod'

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())))

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    ALLOW_DEV_PROVIDERS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4310),
    API_PREFIX: z.string().default('/api/v1'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    CORS_ORIGINS: z.string().default('http://localhost:5310'),
    PORTAL_URL: z.string().url().default('http://localhost:5310'),
    TRUST_PROXY: bool.default(false),
    MONGO_URI: z.string().min(1).default('mongodb://127.0.0.1:27081/dexter_erp?replicaSet=rs0&directConnection=true'),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_ISSUER: z.string().default('dexter-erp'),
    OTP_PEPPER: z.string().min(16),
    EXPOSE_DEV_OTP: bool.default(false),
    BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
    AUTH_RATE_LIMIT_WINDOW_MIN: z.coerce.number().positive().default(15),
    /** Per-identity (email / mobile / challenge) limit on the public auth steps, on top of the per-IP limit. */
    AUTH_IDENTITY_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
    /** CAPTCHA after repeated failed logins: dev = arithmetic placeholder; turnstile / recaptcha verify a widget token. */
    CAPTCHA_PROVIDER: z.enum(['dev', 'turnstile', 'recaptcha']).default('dev'),
    CAPTCHA_SITE_KEY: z.string().optional(),
    CAPTCHA_SECRET_KEY: z.string().optional(),
    /** reCAPTCHA v3 minimum score (ignored by Turnstile / v2). */
    CAPTCHA_MIN_SCORE: z.coerce.number().min(0).max(1).optional(),
    EMAIL_PROVIDER: z.enum(['console', 'smtp', 'ses']).default('console'),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().default(587),
    SMTP_SECURE: bool.default(false),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    EMAIL_FROM: z.string().default('Dexter India ERP <no-reply@dexterindia.com>'),
    SMS_PROVIDER: z.enum(['console', 'msg91', 'twilio']).default('console'),
    STORAGE_PROVIDER: z.enum(['local', 's3', 'mongo']).default('local'),
    UPLOAD_DIR: z.string().default('.data/uploads'),
    UPLOAD_MAX_MB: z.coerce.number().positive().default(10),
    /** Larger limit for MP4 evidence videos (complaints). */
    UPLOAD_VIDEO_MAX_MB: z.coerce.number().positive().default(50),
    JOBS_ENABLED: bool.default(true),
    ESCALATION_CRON: z.string().default('*/15 * * * *'),

    // ── Real integrations (docs/INTEGRATIONS.md). Every key comes only from the environment. ──
    AWS_REGION: z.string().default('ap-south-1'),
    // email: Amazon SES (API v2). Credentials: AWS default chain (instance role, or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY).
    SES_REGION: z.string().optional(),
    SES_CONFIGURATION_SET: z.string().optional(),
    // SMS / WhatsApp
    SMS_DEFAULT_COUNTRY_CODE: z.string().regex(/^\d{1,3}$/).default('91'),
    SMS_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    MSG91_AUTH_KEY: z.string().optional(),
    MSG91_SENDER_ID: z.string().optional(),
    MSG91_BASE_URL: z.string().url().default('https://control.msg91.com'),
    /** Our template keys → MSG91 flow template ids (each bound to a DLT template), e.g. "OTP=64ab…,CHARGEBACK_REMINDER=64cd…". */
    MSG91_TEMPLATE_IDS: z.string().default(''),
    MSG91_DEFAULT_TEMPLATE_ID: z.string().optional(),
    MSG91_WHATSAPP_NUMBER: z.string().optional(),
    TWILIO_ACCOUNT_SID: z.string().optional(),
    TWILIO_AUTH_TOKEN: z.string().optional(),
    TWILIO_FROM: z.string().optional(),
    TWILIO_MESSAGING_SERVICE_SID: z.string().optional(),
    TWILIO_WHATSAPP_FROM: z.string().optional(),
    TWILIO_BASE_URL: z.string().url().default('https://api.twilio.com'),
    // storage: S3 (SSE-KMS when S3_KMS_KEY_ID is set, else SSE-S3)
    S3_BUCKET: z.string().optional(),
    S3_REGION: z.string().optional(),
    S3_PREFIX: z.string().default(''),
    S3_KMS_KEY_ID: z.string().optional(),
    S3_ENDPOINT: z.string().url().optional(),
    S3_FORCE_PATH_STYLE: bool.default(false),
    S3_PRESIGN_TTL_SEC: z.coerce.number().int().min(30).max(3600).default(300),
    // OCR: AWS Textract
    OCR_PROVIDER: z.enum(['dev', 'textract']).default('dev'),
    TEXTRACT_REGION: z.string().optional(),
    // bank payouts: RazorpayX
    BANK_PAYOUT_PROVIDER: z.enum(['dev', 'razorpayx']).default('dev'),
    RAZORPAYX_KEY_ID: z.string().optional(),
    RAZORPAYX_KEY_SECRET: z.string().optional(),
    RAZORPAYX_ACCOUNT_NUMBER: z.string().optional(),
    RAZORPAYX_BASE_URL: z.string().url().default('https://api.razorpay.com/v1'),
    /** Shared secret for the HMAC-SHA256 signature on the bank status webhook (POST /api/v1/webhooks/bank-payout). */
    BANK_WEBHOOK_SECRET: z.string().optional(),
    BANK_WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().min(30).default(300),
    /** Daily CBR rows older than this many days are locked (changes need a staff correction with a reason). */
    CBR_DAILY_LOCK_DAYS: z.coerce.number().int().min(0).max(365).default(2),
    /** Payout adjustments whose |delta| exceeds this (integer paise) need a Super Admin / Admin approver. Default ₹50,000. */
    PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE: z.coerce.number().int().min(0).default(5_000_000),
    // GSP (e-invoice IRN)
    GSP_PROVIDER: z.enum(['dev', 'http']).default('dev'),
    GSP_BASE_URL: z.string().url().optional(),
    GSP_AUTH_PATH: z.string().default('/auth'),
    GSP_IRN_PATH: z.string().default('/einvoice/generate'),
    GSP_CANCEL_PATH: z.string().default('/einvoice/cancel'),
    GSP_CLIENT_ID: z.string().optional(),
    GSP_CLIENT_SECRET: z.string().optional(),
    GSP_USERNAME: z.string().optional(),
    GSP_PASSWORD: z.string().optional(),
    GSP_GSTIN: z.string().optional(),
    GSP_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),

    // ── Operations ──
    /** Bearer token for GET /metrics (Prometheus text). Unset → /metrics is disabled (404). */
    METRICS_TOKEN: z.string().optional(),
    /** Audit-log retention in days; 0 → use the security policy value (security_settings.auditRetentionDays). */
    AUDIT_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),
    AUDIT_RETENTION_CRON: z.string().default('30 2 * * *'),
    /** Reminders sent during a chargeback's 24-hour franchise response window (0 = off). 7 → one every 3 h (+3 h … +21 h). */
    CHARGEBACK_REMINDERS_FRANCHISE: z.coerce.number().int().min(0).max(24).default(7),
    CHARGEBACK_REMINDERS_CRM: z.coerce.number().int().min(0).max(24).default(2),
    /** Daily digest of approved CBR / Cash Loading entries to each franchise (+ CBR to the designated e-mail IDs), IST cron. */
    CBR_DAILY_DIGEST_CRON: z.string().default('0 21 * * *'),
    /** Seed of Setup › Notifications › "CBR daily digest" recipients (comma-separated e-mails); edited by Admin afterwards. */
    CBR_DAILY_DIGEST_RECIPIENTS: z.string().default(''),
  })
  .superRefine((e, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
    if (e.EMAIL_PROVIDER === 'smtp' && !e.SMTP_HOST) issue('SMTP_HOST', 'required when EMAIL_PROVIDER=smtp')
    if (e.SMS_PROVIDER === 'msg91' && !e.MSG91_AUTH_KEY) issue('MSG91_AUTH_KEY', 'required when SMS_PROVIDER=msg91')
    if (e.SMS_PROVIDER === 'twilio' && !(e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && (e.TWILIO_FROM || e.TWILIO_MESSAGING_SERVICE_SID)))
      issue('TWILIO_ACCOUNT_SID', 'TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (or TWILIO_MESSAGING_SERVICE_SID) are required when SMS_PROVIDER=twilio')
    if (e.STORAGE_PROVIDER === 's3' && !e.S3_BUCKET) issue('S3_BUCKET', 'required when STORAGE_PROVIDER=s3')
    if (e.BANK_PAYOUT_PROVIDER === 'razorpayx' && !(e.RAZORPAYX_KEY_ID && e.RAZORPAYX_KEY_SECRET && e.RAZORPAYX_ACCOUNT_NUMBER))
      issue('RAZORPAYX_KEY_ID', 'RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET and RAZORPAYX_ACCOUNT_NUMBER are required when BANK_PAYOUT_PROVIDER=razorpayx')
    if (e.GSP_PROVIDER === 'http' && !e.GSP_BASE_URL) issue('GSP_BASE_URL', 'required when GSP_PROVIDER=http')
    if (e.CAPTCHA_PROVIDER !== 'dev' && !(e.CAPTCHA_SITE_KEY && e.CAPTCHA_SECRET_KEY)) issue('CAPTCHA_SECRET_KEY', 'CAPTCHA_SITE_KEY and CAPTCHA_SECRET_KEY are required when CAPTCHA_PROVIDER is turnstile / recaptcha')
    if (e.BANK_WEBHOOK_SECRET !== undefined && e.BANK_WEBHOOK_SECRET.length < 16) issue('BANK_WEBHOOK_SECRET', 'must be at least 16 characters')
    if (e.METRICS_TOKEN !== undefined && e.METRICS_TOKEN.length < 16) issue('METRICS_TOKEN', 'must be at least 16 characters')
    // production hardening: no dev shortcuts, no sample secrets
    if (e.NODE_ENV === 'production') {
      if (e.EXPOSE_DEV_OTP) issue('EXPOSE_DEV_OTP', 'must be false in production')
      const sample = (v: string) => /change-?me|test-secret|test-pepper|example|placeholder/i.test(v)
      if (sample(e.JWT_ACCESS_SECRET)) issue('JWT_ACCESS_SECRET', 'is a sample / default value — generate a random secret for production')
      if (sample(e.OTP_PEPPER) || e.OTP_PEPPER.length < 32) issue('OTP_PEPPER', 'must be a random value of at least 32 characters in production')
      if (e.JWT_ACCESS_SECRET === e.OTP_PEPPER) issue('OTP_PEPPER', 'must differ from JWT_ACCESS_SECRET')
      if (e.BANK_PAYOUT_PROVIDER !== 'dev' && !e.BANK_WEBHOOK_SECRET) issue('BANK_WEBHOOK_SECRET', 'required in production when a real bank payout provider is configured')
      const origins = e.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
      if (!origins.length || origins.some((o) => o === '*' || !o.startsWith('https://'))) issue('CORS_ORIGINS', 'must list the https:// portal origin(s) in production (no *, no http://)')
      // Console providers silently drop OTPs / emails — refuse unless explicitly accepted (e.g. a closed pilot).
      if (!e.ALLOW_DEV_PROVIDERS) {
        if (e.EMAIL_PROVIDER === 'console') issue('EMAIL_PROVIDER', 'console does not send email — set smtp or ses (or ALLOW_DEV_PROVIDERS=true for a pilot)')
        if (e.SMS_PROVIDER === 'console') issue('SMS_PROVIDER', 'console does not send SMS — set msg91 or twilio (or ALLOW_DEV_PROVIDERS=true for a pilot)')
      }
    }
  })

export type Env = z.infer<typeof EnvSchema>

/** Parse an environment object without throwing. Empty values (`KEY=`) count as unset, so defaults / "optional" apply. */
export const parseEnv = (source: Record<string, string | undefined>) => EnvSchema.safeParse(Object.fromEntries(Object.entries(source).filter(([, v]) => v !== '')))

function load(): Env {
  const parsed = parseEnv(process.env)
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new Error(`Invalid environment configuration:\n${lines}`)
  }
  return parsed.data
}

export const env: Env = load()
export const corsOrigins = env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
export const isProd = env.NODE_ENV === 'production'
export const isTest = env.NODE_ENV === 'test'
