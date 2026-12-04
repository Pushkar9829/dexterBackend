// Real-provider implementations (no network): env-driven selection, request shapes with mocked fetch / SDK clients,
// webhook HMAC verification, RazorpayX idempotency, Textract parsing, HTTP GSP and the production env checks.
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { describe, expect, it, vi } from 'vitest'
import { env, parseEnv, type Env } from '../src/config/env.js'
import { mapRazorpayStatus, payoutIdempotencyKey, RazorpayXPayout, selectBankPayout, signGenericWebhook, verifyWebhookSignature, DevBankPayout } from '../src/providers/bankpayout.js'
import { ConsoleEmailProvider, selectEmailProvider, SesEmailProvider, SmtpEmailProvider } from '../src/providers/email.js'
import { DevGsp, HttpGsp, selectGsp, toNicPayload } from '../src/providers/gsp.js'
import { DevOcrProvider, selectOcrProvider, TextractOcrProvider, textractToText } from '../src/providers/ocr.js'
import { ConsoleSmsProvider, Msg91SmsProvider, normaliseMobile, parseTemplateMap, selectSmsProvider, TwilioSmsProvider } from '../src/providers/sms.js'
import { LocalDiskStorage, S3Storage, selectStorageProvider } from '../src/providers/storage.js'
import { createHmac } from 'node:crypto'

const cfg = (over: Partial<Env>): Env => ({ ...env, ...over }) as Env
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('provider selection (env)', () => {
  it('defaults stay on the development implementations', () => {
    expect(selectEmailProvider(cfg({}))).toBeInstanceOf(ConsoleEmailProvider)
    expect(selectSmsProvider(cfg({}))).toBeInstanceOf(ConsoleSmsProvider)
    expect(selectStorageProvider(cfg({}))).toBeInstanceOf(LocalDiskStorage)
    expect(selectOcrProvider(cfg({}))).toBeInstanceOf(DevOcrProvider)
    expect(selectBankPayout(cfg({}))).toBeInstanceOf(DevBankPayout)
    expect(selectGsp(cfg({}))).toBeInstanceOf(DevGsp)
  })
  it('each env switch picks the real provider', () => {
    expect(selectEmailProvider(cfg({ EMAIL_PROVIDER: 'ses' }))).toBeInstanceOf(SesEmailProvider)
    expect(selectEmailProvider(cfg({ EMAIL_PROVIDER: 'smtp', SMTP_HOST: 'smtp.invalid' }))).toBeInstanceOf(SmtpEmailProvider)
    expect(selectSmsProvider(cfg({ SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'k' }))).toBeInstanceOf(Msg91SmsProvider)
    expect(selectSmsProvider(cfg({ SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM: '+1555' }))).toBeInstanceOf(TwilioSmsProvider)
    expect(selectStorageProvider(cfg({ STORAGE_PROVIDER: 's3', S3_BUCKET: 'b' }))).toBeInstanceOf(S3Storage)
    expect(selectOcrProvider(cfg({ OCR_PROVIDER: 'textract' }))).toBeInstanceOf(TextractOcrProvider)
    expect(selectBankPayout(cfg({ BANK_PAYOUT_PROVIDER: 'razorpayx', RAZORPAYX_KEY_ID: 'k', RAZORPAYX_KEY_SECRET: 's', RAZORPAYX_ACCOUNT_NUMBER: '1' }))).toBeInstanceOf(RazorpayXPayout)
    expect(selectGsp(cfg({ GSP_PROVIDER: 'http', GSP_BASE_URL: 'https://gsp.invalid' }))).toBeInstanceOf(HttpGsp)
  })
})

describe('env validation', () => {
  const base = { JWT_ACCESS_SECRET: 'x'.repeat(40), OTP_PEPPER: 'y'.repeat(40) }
  const issues = (src: Record<string, string>) => {
    const r = parseEnv(src)
    return r.success ? [] : r.error.issues.map((i) => i.path.join('.'))
  }
  it('requires the keys of the selected provider', () => {
    expect(issues({ ...base, SMS_PROVIDER: 'msg91' })).toContain('MSG91_AUTH_KEY')
    expect(issues({ ...base, SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC' })).toContain('TWILIO_ACCOUNT_SID')
    expect(issues({ ...base, STORAGE_PROVIDER: 's3' })).toContain('S3_BUCKET')
    expect(issues({ ...base, BANK_PAYOUT_PROVIDER: 'razorpayx' })).toContain('RAZORPAYX_KEY_ID')
    expect(issues({ ...base, GSP_PROVIDER: 'http' })).toContain('GSP_BASE_URL')
    expect(issues({ ...base, METRICS_TOKEN: 'short' })).toContain('METRICS_TOKEN')
    expect(issues(base)).toEqual([])
    // empty values (KEY= in .env files) count as unset
    expect(issues({ ...base, METRICS_TOKEN: '', S3_ENDPOINT: '', GSP_BASE_URL: '', BANK_WEBHOOK_SECRET: '' })).toEqual([])
    expect(parseEnv({ ...base, AUDIT_RETENTION_DAYS: '' }).data?.AUDIT_RETENTION_DAYS).toBe(0)
  })
  it('production refuses dev OTP exposure, sample secrets and an unsigned bank webhook', () => {
    const prod = { ...base, NODE_ENV: 'production', CORS_ORIGINS: 'https://erp.dexterindia.com', ALLOW_DEV_PROVIDERS: 'true' }
    expect(issues(prod)).toEqual([])
    // production hardening: https CORS origins only; console email / SMS providers need an explicit pilot opt-in
    expect(issues({ ...prod, CORS_ORIGINS: 'http://localhost:5310' })).toContain('CORS_ORIGINS')
    expect(issues({ ...prod, ALLOW_DEV_PROVIDERS: 'false' })).toEqual(expect.arrayContaining(['EMAIL_PROVIDER', 'SMS_PROVIDER']))
    expect(issues({ ...prod, EXPOSE_DEV_OTP: 'true' })).toContain('EXPOSE_DEV_OTP')
    expect(issues({ ...prod, JWT_ACCESS_SECRET: 'change-me-to-a-long-random-secret-at-least-32-chars' })).toContain('JWT_ACCESS_SECRET')
    expect(issues({ ...prod, OTP_PEPPER: 'change-me-another-long-random-secret-32-chars' })).toContain('OTP_PEPPER')
    expect(issues({ ...prod, OTP_PEPPER: 'z'.repeat(20) })).toContain('OTP_PEPPER')
    expect(issues({ ...prod, OTP_PEPPER: base.JWT_ACCESS_SECRET })).toContain('OTP_PEPPER')
    expect(issues({ ...prod, BANK_PAYOUT_PROVIDER: 'razorpayx', RAZORPAYX_KEY_ID: 'k', RAZORPAYX_KEY_SECRET: 's', RAZORPAYX_ACCOUNT_NUMBER: '1' })).toContain('BANK_WEBHOOK_SECRET')
    // the same values are fine outside production
    expect(issues({ ...base, EXPOSE_DEV_OTP: 'true', JWT_ACCESS_SECRET: 'change-me-to-a-long-random-secret-at-least-32-chars' })).toEqual([])
  })
})

describe('bank webhook signature', () => {
  const secret = 'whsec-0123456789abcdef'
  const body = Buffer.from(JSON.stringify({ results: [{ ref: 'PL0000001', status: 'Credited', utr: 'UTR12345678' }] }))
  const now = 1_790_000_000_000
  it('generic scheme: valid signature + fresh timestamp passes; tampering, stale, missing fail', () => {
    const h = signGenericWebhook(secret, body.toString(), now / 1000)
    expect(verifyWebhookSignature({ scheme: 'generic', rawBody: body, headers: h, secret, nowMs: now })).toEqual({ ok: true })
    expect(verifyWebhookSignature({ scheme: 'generic', rawBody: Buffer.from(body.toString().replace('Credited', 'Failed')), headers: h, secret, nowMs: now })).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' })
    expect(verifyWebhookSignature({ scheme: 'generic', rawBody: body, headers: h, secret: 'another-secret-xxxxxx', nowMs: now })).toMatchObject({ reason: 'BAD_SIGNATURE' })
    expect(verifyWebhookSignature({ scheme: 'generic', rawBody: body, headers: h, secret, nowMs: now + 10 * 60_000, toleranceSec: 300 })).toMatchObject({ reason: 'STALE_TIMESTAMP' })
    expect(verifyWebhookSignature({ scheme: 'generic', rawBody: body, headers: { 'x-bank-signature': h['x-bank-signature'] }, secret, nowMs: now })).toMatchObject({ reason: 'MISSING_TIMESTAMP' })
    expect(verifyWebhookSignature({ scheme: 'generic', rawBody: body, headers: {}, secret, nowMs: now })).toMatchObject({ reason: 'MISSING_SIGNATURE' })
    expect(verifyWebhookSignature({ scheme: 'generic', rawBody: body, headers: h, secret: undefined })).toMatchObject({ reason: 'NO_SECRET' })
    // signature without the sha256= prefix and in upper case is accepted
    expect(verifyWebhookSignature({ scheme: 'generic', rawBody: body, headers: { ...h, 'x-bank-signature': h['x-bank-signature'].slice(7).toUpperCase() }, secret, nowMs: now })).toEqual({ ok: true })
  })
  it('razorpay scheme: HMAC-SHA256 hex of the raw body', () => {
    const sig = createHmac('sha256', secret).update(body).digest('hex')
    expect(verifyWebhookSignature({ scheme: 'razorpay', rawBody: body, headers: { 'x-razorpay-signature': sig }, secret })).toEqual({ ok: true })
    expect(verifyWebhookSignature({ scheme: 'razorpay', rawBody: body, headers: { 'x-razorpay-signature': sig.slice(0, -2) + '00' }, secret })).toMatchObject({ reason: 'BAD_SIGNATURE' })
    expect(verifyWebhookSignature({ scheme: 'razorpay', rawBody: body, headers: { 'x-razorpay-signature': 'abc' }, secret })).toMatchObject({ reason: 'BAD_SIGNATURE' })
  })
})

describe('RazorpayX payouts', () => {
  const opts = { keyId: 'rzp_test_key', keySecret: 'secret', accountNumber: '2323230000000001', baseUrl: 'https://rzp.invalid/v1' }
  const req = { batchRef: 'PAYOUT_NOV26', debitAccount: 'X', paymentMode: 'NEFT' as const, valueDate: '2026-11-30', items: [{ ref: 'PL0000001', beneficiaryName: 'Awadh Banking Point', accountNo: '123456789012', ifsc: 'HDFC0000001', amountPaise: 150000, narration: 'PAYOUT_NOV26 DXUP0001 / x' }] }
  it('creates one payout per line with a deterministic idempotency key that changes per attempt', async () => {
    const fetchImpl = vi.fn(async () => jsonRes({ id: 'pout_1', status: 'queued' }))
    const p = new RazorpayXPayout(opts, fetchImpl)
    const file = await p.submit(req)
    expect(file.count).toBe(1)
    expect(file.providerRef).toMatch(/^RZPX-PAYOUT_NOV26-/)
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit]
    expect(url).toBe('https://rzp.invalid/v1/payouts')
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toBe(`Basic ${Buffer.from('rzp_test_key:secret').toString('base64')}`)
    expect(headers['X-Payout-Idempotency']).toBe(payoutIdempotencyKey(req, req.items[0]!))
    const sent = JSON.parse(String(init.body))
    expect(sent).toMatchObject({ account_number: opts.accountNumber, amount: 150000, currency: 'INR', mode: 'NEFT', reference_id: 'PL0000001:1', fund_account: { bank_account: { ifsc: 'HDFC0000001', account_number: '123456789012' } } })
    expect(sent.narration).toMatch(/^[A-Za-z0-9 ]{1,30}$/)
    expect(payoutIdempotencyKey(req, { ...req.items[0]!, attempt: 2 })).not.toBe(payoutIdempotencyKey(req, req.items[0]!))
  })
  it('a rejected line fails the submit (retry re-uses the keys); status + webhook map processed / reversed', async () => {
    const p = new RazorpayXPayout(opts, vi.fn(async () => jsonRes({ error: { code: 'BAD_REQUEST_ERROR', description: 'invalid ifsc' } }, 400)))
    await expect(p.submit(req)).rejects.toThrow(/rejected 1 of 1/)
    const poll = new RazorpayXPayout(opts, vi.fn(async () => jsonRes({ items: [{ id: 'pout_old', reference_id: 'PL0000001', status: 'reversed', created_at: 1, status_details: { description: 'Beneficiary bank down' } }, { id: 'pout_new', reference_id: 'PL0000001', status: 'processed', utr: 'hdfcn52026113000001', created_at: 2 }] })))
    expect(await poll.status('x', ['PL0000001'])).toEqual([expect.objectContaining({ ref: 'PL0000001', status: 'Credited', utr: 'HDFCN52026113000001' })])
    expect(mapRazorpayStatus({ id: 'p', reference_id: 'PL1', status: 'reversed', status_details: { description: 'Account closed' } })).toMatchObject({ status: 'Failed', reason: 'Account closed' })
    expect(mapRazorpayStatus({ id: 'p', reference_id: 'PL1', status: 'processing' }).status).toBe('Pending')
    expect(poll.parseWebhook({ event: 'payout.processed', payload: { payout: { entity: { id: 'p', reference_id: 'PL9', status: 'processed', utr: 'UTR99999999' } } } })).toEqual([expect.objectContaining({ ref: 'PL9', status: 'Credited', utr: 'UTR99999999' })])
    expect(poll.parseWebhook({ event: 'other' })).toEqual([])
  })
})

describe('SMS / WhatsApp', () => {
  it('normalises Indian numbers and parses the DLT template map', () => {
    expect(normaliseMobile('98765 43210')).toBe('919876543210')
    expect(normaliseMobile('+91-98765-43210')).toBe('919876543210')
    expect(parseTemplateMap('OTP=64ab1, CHARGEBACK_REMINDER = 64cd2,bad')).toEqual({ OTP: '64ab1', CHARGEBACK_REMINDER: '64cd2' })
  })
  it('MSG91 sends through the flow API with the mapped DLT template; unmapped templates are refused locally', async () => {
    const fetchImpl = vi.fn(async () => jsonRes({ type: 'success', message: 'req-1' }))
    const p = new Msg91SmsProvider({ authKey: 'AUTH', senderId: 'DEXTER', baseUrl: 'https://msg91.invalid', templates: { OTP: '64aa00bb11cc22dd' }, countryCode: '91', timeoutMs: 1000 }, fetchImpl)
    expect(await p.send({ to: '9876543210', text: 'Your OTP is 123456', templateId: 'OTP', vars: { otp: '123456' } })).toEqual({ ok: true, providerId: 'req-1' })
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit]
    expect(url).toBe('https://msg91.invalid/api/v5/flow/')
    expect((init.headers as Record<string, string>).authkey).toBe('AUTH')
    expect(JSON.parse(String(init.body))).toEqual({ template_id: '64aa00bb11cc22dd', short_url: '0', sender: 'DEXTER', recipients: [{ mobiles: '919876543210', otp: '123456' }] })
    const r = await p.send({ to: '9876543210', text: 'x', templateId: 'UNKNOWN' })
    expect(r.ok).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect((await new Msg91SmsProvider({ authKey: 'A', baseUrl: 'https://msg91.invalid', templates: {}, defaultTemplateId: 'deadbeefdeadbeef', countryCode: '91', timeoutMs: 1000 }, vi.fn(async () => jsonRes({ type: 'error', message: 'Invalid template' }))).send({ to: '9876543210', text: 'x' })).error).toBe('Invalid template')
  })
  it('Twilio posts form data with basic auth (SMS and WhatsApp)', async () => {
    const fetchImpl = vi.fn(async () => jsonRes({ sid: 'SM1', status: 'queued' }, 201))
    const p = new TwilioSmsProvider({ accountSid: 'AC123', authToken: 'tok', from: '+15550001111', whatsappFrom: '+14155238886', baseUrl: 'https://twilio.invalid', countryCode: '91', timeoutMs: 1000 }, fetchImpl)
    expect(await p.send({ to: '9876543210', text: 'hello' })).toEqual({ ok: true, providerId: 'SM1' })
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit]
    expect(url).toBe('https://twilio.invalid/2010-04-01/Accounts/AC123/Messages.json')
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({ Body: 'hello', To: '+919876543210', From: '+15550001111' })
    await p.send({ to: '9876543210', text: 'hi', channel: 'whatsapp' })
    const wa = Object.fromEntries(new URLSearchParams(String((fetchImpl.mock.calls[1]! as unknown as [string, RequestInit])[1].body)))
    expect(wa).toMatchObject({ To: 'whatsapp:+919876543210', From: 'whatsapp:+14155238886' })
    const down = new TwilioSmsProvider({ accountSid: 'AC', authToken: 't', from: '+1', baseUrl: 'https://twilio.invalid', countryCode: '91', timeoutMs: 1000 }, vi.fn(async () => jsonRes({ message: 'Unauthorized' }, 401)))
    expect((await down.send({ to: '9876543210', text: 'x' })).ok).toBe(false)
  })
})

describe('SES email', () => {
  it('builds the SESv2 request and returns the message id', async () => {
    const sendFn = vi.fn(async () => ({ MessageId: 'ses-1' }))
    const p = new SesEmailProvider({ region: 'ap-south-1', from: 'Dexter <no-reply@example.test>', configurationSet: 'erp' }, { send: sendFn })
    expect(await p.send({ to: ['a@example.test'], cc: [], subject: 'S', text: 'T' })).toEqual({ ok: true, providerId: 'ses-1' })
    const input = (sendFn.mock.calls[0]! as unknown as [{ input: any }])[0].input
    expect(input).toMatchObject({ FromEmailAddress: 'Dexter <no-reply@example.test>', Destination: { ToAddresses: ['a@example.test'] }, ConfigurationSetName: 'erp', Content: { Simple: { Subject: { Data: 'S' }, Body: { Text: { Data: 'T' } } } } })
    expect(input.Destination.CcAddresses).toBeUndefined()
    const failing = new SesEmailProvider({ region: 'ap-south-1', from: 'x@example.test' }, { send: async () => Promise.reject(new Error('MessageRejected')) })
    expect(await failing.send({ to: ['a@example.test'], subject: 'S', text: 'T' })).toEqual({ ok: false, error: 'MessageRejected' })
  })
  it('sends attachments as raw MIME (PDF reaches the recipient)', async () => {
    const sendFn = vi.fn(async () => ({ MessageId: 'ses-raw' }))
    const p = new SesEmailProvider({ region: 'ap-south-1', from: 'no-reply@example.test' }, { send: sendFn })
    expect(await p.send({ to: ['a@example.test'], bcc: ['b@example.test'], subject: 'Statement', text: 'See attached', attachments: [{ filename: 'statement.pdf', content: Buffer.from('%PDF-1.4 test'), contentType: 'application/pdf' }] })).toEqual({ ok: true, providerId: 'ses-raw' })
    const input = (sendFn.mock.calls[0]! as unknown as [{ input: any }])[0].input
    expect(input.Content.Simple).toBeUndefined()
    const raw = Buffer.from(input.Content.Raw.Data).toString()
    expect(raw).toContain('filename=statement.pdf')
    expect(raw).toContain('application/pdf')
    expect(raw).not.toContain('b@example.test') // Bcc only in the envelope
    expect(input.Destination.BccAddresses).toEqual(['b@example.test'])
  })
})

describe('S3 storage', () => {
  it('puts with SSE-KMS under the prefix, reads back, rejects traversal', async () => {
    const calls: any[] = []
    const fake = { send: vi.fn(async (cmd: any) => (calls.push(cmd.input), cmd instanceof GetObjectCommand ? { Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } } : {})) }
    const s = new S3Storage({ bucket: 'dexter-docs', region: 'ap-south-1', prefix: '/erp/', kmsKeyId: 'arn:aws:kms:ap-south-1:000000000000:key/test', presignTtlSec: 300 }, fake)
    await s.put('2026/11/FIL-000001.pdf', Buffer.from('%PDF-'), 'application/pdf')
    expect(calls[0]).toMatchObject({ Bucket: 'dexter-docs', Key: 'erp/2026/11/FIL-000001.pdf', ContentType: 'application/pdf', ServerSideEncryption: 'aws:kms', SSEKMSKeyId: 'arn:aws:kms:ap-south-1:000000000000:key/test' })
    expect([...(await s.get('2026/11/FIL-000001.pdf'))]).toEqual([1, 2, 3])
    await s.delete('2026/11/FIL-000001.pdf')
    expect(calls[2]).toEqual({ Bucket: 'dexter-docs', Key: 'erp/2026/11/FIL-000001.pdf' })
    expect(() => s.objectKey('../../etc/passwd')).toThrow(/Invalid storage key/)
    const noKms = new S3Storage({ bucket: 'b', region: 'ap-south-1', presignTtlSec: 300 }, fake)
    await noKms.put('k.pdf', Buffer.from('x'), 'application/pdf')
    expect(calls[3]).toMatchObject({ Key: 'k.pdf', ServerSideEncryption: 'AES256' })
  })
  it('presigned download URL is signed offline (no network) and expires', async () => {
    const client = new S3Client({ region: 'ap-south-1', credentials: { accessKeyId: 'AKIAEXAMPLETEST00000', secretAccessKey: 'testsecretkeytestsecretkey0000000000000' } })
    const s = new S3Storage({ bucket: 'dexter-docs', region: 'ap-south-1', prefix: 'erp', presignTtlSec: 120 }, client)
    const r = await s.signedUrl('2026/11/FIL-000001.pdf', { fileName: 'cheque "scan".pdf', contentType: 'application/pdf' })
    const u = new URL(r.url)
    expect(u.hostname).toContain('dexter-docs')
    expect(u.pathname).toBe('/erp/2026/11/FIL-000001.pdf')
    expect(u.searchParams.get('X-Amz-Expires')).toBe('120')
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/)
    expect(u.searchParams.get('response-content-disposition')).toBe('attachment; filename="cheque scan.pdf"')
    expect(r.expiresAt.getTime()).toBeGreaterThan(Date.now())
  })
})

describe('Textract OCR', () => {
  const blocks = [
    { Id: 'l1', BlockType: 'LINE', Text: 'Statement of account', Confidence: 99 },
    { Id: 'l2', BlockType: 'LINE', Text: 'Terminal ID: DXUP001234', Confidence: 95 },
    { Id: 'k1', BlockType: 'KEY_VALUE_SET', EntityTypes: ['KEY'], Relationships: [{ Type: 'CHILD', Ids: ['w1', 'w2'] }, { Type: 'VALUE', Ids: ['v1'] }] },
    { Id: 'v1', BlockType: 'KEY_VALUE_SET', EntityTypes: ['VALUE'], Relationships: [{ Type: 'CHILD', Ids: ['w3'] }] },
    { Id: 'w1', BlockType: 'WORD', Text: 'Account' },
    { Id: 'w2', BlockType: 'WORD', Text: 'No:' },
    { Id: 'w3', BlockType: 'WORD', Text: 'XXXX55667788' },
  ]
  it('turns lines + FORMS key/values into suggested fields', async () => {
    expect(textractToText(blocks).pairs).toEqual([['Account No', 'XXXX55667788']])
    const p = new TextractOcrProvider('ap-south-1', { send: async () => ({ Blocks: blocks }) })
    const r = await p.extract({ kind: 'wla', fileName: 'wla_2026-10.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-') })
    expect(r).toMatchObject({ provider: 'aws-textract', requiresConfirmation: true, fields: { period: '2026-10', atmId: 'DXUP001234', accountLast4: '7788' } })
    expect(r.confidence).toBeGreaterThan(0.9)
  })
  it('text files and Textract errors fall back to the development parser', async () => {
    const send = vi.fn(async () => Promise.reject(Object.assign(new Error('bad'), { name: 'UnsupportedDocumentException' })))
    const p = new TextractOcrProvider('ap-south-1', { send })
    expect((await p.extract({ kind: 'tds', fileName: 'tds_Q1.csv', mimeType: 'text/csv', data: Buffer.from('TDS Amount: 1,200') })).provider).toBe('dev-heuristic')
    expect(send).not.toHaveBeenCalled()
    const r = await p.extract({ kind: 'tds', fileName: 'FR-UP-00305_16A_Q2.png', mimeType: 'image/png', data: Buffer.from([0x89]) })
    expect(r.provider).toBe('dev-heuristic')
    expect(r.notes[0]).toMatch(/UnsupportedDocumentException/)
    expect(r.fields).toMatchObject({ frId: 'FR-UP-00305', quarter: 'Q2' })
  })
})

describe('HTTP GSP', () => {
  const req = { supplierGstin: '09AABCD1234E1Z5', buyerGstin: '27AAACR5055K1Z5', invoiceNo: 'INV/26/001', invoiceDate: '2026-11-20', taxablePaise: 100000, cgstPaise: 0, sgstPaise: 0, igstPaise: 18000, totalPaise: 118000 }
  it('authenticates once, posts the NIC payload, maps the IRN response', async () => {
    const fetchImpl = vi.fn(async (url: string) => (url.endsWith('/auth') ? jsonRes({ data: { AuthToken: 'tok-1', expires_in: 3600 } }) : jsonRes({ data: { Irn: 'a'.repeat(64), AckNo: 112010000000001, AckDt: '2026-11-20 10:00:00', SignedQRCode: 'qr' } })))
    const g = new HttpGsp({ baseUrl: 'https://gsp.invalid', authPath: '/auth', irnPath: '/irn', cancelPath: '/cancel', clientId: 'cid', gstin: '09AABCD1234E1Z5', username: 'u', password: 'p', timeoutMs: 1000 }, fetchImpl)
    expect(await g.generateIrn(req)).toEqual({ ok: true, irn: 'a'.repeat(64), ackNo: '112010000000001', ackDate: '2026-11-20 10:00:00', signedQr: 'qr' })
    await g.generateIrn({ ...req, invoiceNo: 'INV/26/002' })
    expect(fetchImpl.mock.calls.filter((c) => String(c[0]).endsWith('/auth'))).toHaveLength(1) // token cached
    const irnCall = fetchImpl.mock.calls.find((c) => String(c[0]).endsWith('/irn'))! as unknown as [string, RequestInit]
    expect((irnCall[1].headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    expect(JSON.parse(String(irnCall[1].body))).toEqual(toNicPayload(req))
    expect(toNicPayload(req)).toMatchObject({ DocDtls: { No: 'INV/26/001', Dt: '20/11/2026' }, ValDtls: { AssVal: 1000, IgstVal: 180, TotInvVal: 1180 } })
  })
  it('maps GSP errors and refuses invalid GSTINs locally', async () => {
    const fetchImpl = vi.fn(async (url: string) => (url.endsWith('/auth') ? jsonRes({ AuthToken: 't' }) : jsonRes({ ErrorDetails: [{ ErrorCode: '2150', ErrorMessage: 'Duplicate IRN' }] }, 400)))
    const g = new HttpGsp({ baseUrl: 'https://gsp.invalid', authPath: '/auth', irnPath: '/irn', cancelPath: '/cancel', timeoutMs: 1000 }, fetchImpl)
    expect(await g.generateIrn(req)).toEqual({ ok: false, code: '2150', error: 'Duplicate IRN' })
    expect(await g.generateIrn({ ...req, buyerGstin: 'BAD' })).toMatchObject({ ok: false, code: 'INVALID_BUYER_GSTIN' })
  })
})
