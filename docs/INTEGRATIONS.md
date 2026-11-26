# Integrations — real providers

Every external service sits behind a provider interface in `src/providers/`. The **development implementation is the default** for each one, so a fresh checkout (and the test suite) never calls an outside service. A real provider is switched on only by environment variables; keys are read **only from the environment** (never from code, the database or the frontend).

| Area | Env switch | Default (dev) | Real implementations | File |
|---|---|---|---|---|
| Email | `EMAIL_PROVIDER` | `console` (logs, in-memory outbox) | `smtp` (company SMTP), `ses` (Amazon SES v2) | `email.ts` |
| SMS / WhatsApp | `SMS_PROVIDER` | `console` | `msg91` (DLT flow templates, WhatsApp templates), `twilio` | `sms.ts` |
| File storage | `STORAGE_PROVIDER` | `local` (`UPLOAD_DIR`) | `s3` (SSE-KMS / SSE-S3, presigned download links) | `storage.ts` |
| OCR | `OCR_PROVIDER` | `dev` (file-name / text heuristics) | `textract` (AWS Textract AnalyzeDocument FORMS) | `ocr.ts` |
| Bank payouts | `BANK_PAYOUT_PROVIDER` | `dev` (NEFT bulk CSV, simulated bank) | `razorpayx` (Payouts API, idempotency keys) — **skeleton** | `bankpayout.ts` |
| GST e-invoice (IRN) | `GSP_PROVIDER` | `dev` (deterministic IRN) | `http` (configurable GSP over HTTPS) — **skeleton** | `gsp.ts` |
| AI observations | `ANTHROPIC_API_KEY` | rules engine | Anthropic API (see `ai.ts` header — sends operational facts off-box) | `ai.ts` |

The app refuses to start when a selected provider is missing a required key (zod validation in `src/config/env.ts`), and in `NODE_ENV=production` it also refuses `EXPOSE_DEV_OTP=true`, sample secrets (`change-me…`), an `OTP_PEPPER` shorter than 32 characters or equal to `JWT_ACCESS_SECRET`, and a real bank provider without `BANK_WEBHOOK_SECRET`. Empty values (`KEY=`) count as unset.

How to enable any provider: put the variables in the server's environment (or `.env`), restart the API, then run the smoke check listed for it below on **staging** first.

> Cost figures below are indicative list prices at the time of writing, for budgeting only — confirm current pricing and any negotiated rates with each vendor before go-live.

---

## Email — Amazon SES (`EMAIL_PROVIDER=ses`) or SMTP (`EMAIL_PROVIDER=smtp`)

**What the client provides**
- An AWS account (the same one that hosts the app is fine) with SES in `ap-south-1` (Mumbai) **moved out of the SES sandbox** (support request: expected volume, bounce handling, use case = transactional ERP notifications).
- The sending domain (e.g. `dexterindia.com`) verified in SES: DKIM CNAME records (3), a custom MAIL FROM subdomain (MX + SPF TXT) and a DMARC TXT record — DNS access is required.
- The From address (`EMAIL_FROM`), e.g. `Dexter India ERP <no-reply@dexterindia.com>`.

**Variables**

| Variable | Required | Notes |
|---|---|---|
| `EMAIL_PROVIDER=ses` | yes | |
| `EMAIL_FROM` | yes | must be on the verified domain |
| `AWS_REGION` / `SES_REGION` | no | `SES_REGION` overrides, default `ap-south-1` |
| `SES_CONFIGURATION_SET` | no | set to publish bounce / complaint events (SNS / CloudWatch) |
| AWS credentials | yes | EC2 instance role with `ses:SendEmail` (preferred) or `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` |

SMTP alternative (company mail server / Google Workspace relay / SES SMTP endpoint): `EMAIL_PROVIDER=smtp`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`.

**Smoke check**: trigger "forgot password" for a test user on staging and confirm the email arrives and `email_log` shows `Sent` with an SES message id.

**Cost**: SES ≈ US$0.10 per 1,000 emails (+ data for attachments); the ERP sends a few thousand workflow emails a month → a few US$/month.

## SMS / WhatsApp — MSG91 (`SMS_PROVIDER=msg91`) or Twilio (`SMS_PROVIDER=twilio`)

`SmsProvider.send({ to, text, templateId?, vars?, channel? })` — `channel: 'whatsapp'` uses the same provider's WhatsApp API. Indian numbers are normalised to `91XXXXXXXXXX` (`SMS_DEFAULT_COUNTRY_CODE`). Used by SMS OTP (when the security policy enables it) and the chargeback reminders (template key `CHARGEBACK_REMINDER`).

**What the client provides (India, TRAI DLT — mandatory for any provider)**
- DLT registration of the company as Principal Entity (Jio / Vi / Airtel / BSNL portal), approved **header** (sender id, e.g. `DEXTER`) and approved **content templates** for every message: login OTP, chargeback reminder, and any other alert you switch on. Template text must match what the app sends (variables as `{#var#}`).
- MSG91: account + auth key; one **Flow** per DLT template (Flow template id → `MSG91_TEMPLATE_IDS`); for WhatsApp, an integrated WhatsApp Business number and Meta-approved message templates.
- Twilio (alternative, mostly for international numbers): account SID + auth token, a sender / Messaging Service, DLT registration entered in Twilio's India sender settings; WhatsApp sender approved by Meta.

**Variables**

| Variable | Notes |
|---|---|
| `MSG91_AUTH_KEY` | required for `msg91` |
| `MSG91_SENDER_ID` | DLT header |
| `MSG91_TEMPLATE_IDS` | `OTP=<flowId>,CHARGEBACK_REMINDER=<flowId>` — our template keys → MSG91 flow ids |
| `MSG91_DEFAULT_TEMPLATE_ID` | fallback flow when a key is not mapped (otherwise the send fails locally — nothing unapproved is sent) |
| `MSG91_WHATSAPP_NUMBER` | integrated number for WhatsApp |
| `MSG91_BASE_URL` | default `https://control.msg91.com` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | required for `twilio` |
| `TWILIO_FROM` or `TWILIO_MESSAGING_SERVICE_SID` | sender |
| `TWILIO_WHATSAPP_FROM` | e.g. `whatsapp:+14155238886` |
| `SMS_TIMEOUT_MS` | default 10 s |

Flow variables: the app sends `vars` as the flow's variables (OTP — key `OTP`: `otp`, `minutes`; chargeback reminder — key `CHARGEBACK_REMINDER`: `var1` = case id, `var2` = ATM id, `var3` = hours left). Name the MSG91 flow variables accordingly. Without `vars` the full text goes in `var1`.

**Smoke check**: on staging set the security policy `smsOtpEnabled`, log in as a test user with your own mobile, confirm delivery in the MSG91 delivery report.

**Cost**: DLT registration ≈ ₹5,000–6,000 one-time per operator portal; MSG91 transactional SMS ≈ ₹0.15–0.25 per SMS; WhatsApp utility / authentication templates ≈ ₹0.12–0.15 per message (Meta fee) + MSG91 margin; Twilio SMS to India ≈ US$0.08 per segment.

## File storage — Amazon S3 (`STORAGE_PROVIDER=s3`)

Objects are stored under `S3_PREFIX/<yyyy>/<mm>/<fileId>.<ext>` and encrypted at rest: **SSE-KMS** when `S3_KMS_KEY_ID` is set, otherwise SSE-S3 (AES-256). The bucket stays private; downloads go through the API (`GET /files/:id/download`, permission-checked and audited) or through a short-lived **presigned GET** link (`GET /files/:id/url`, lifetime `S3_PRESIGN_TTL_SEC`, every issued link audited).

**What the client provides**: a private bucket in `ap-south-1` (Block Public Access on, versioning on, lifecycle rule for old versions), optionally a customer-managed KMS key; an IAM role for the EC2 instance with `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` on `arn:aws:s3:::<bucket>/<prefix>/*` (+ `kms:Encrypt`, `kms:Decrypt`, `kms:GenerateDataKey` on the key).

| Variable | Notes |
|---|---|
| `S3_BUCKET` | required |
| `S3_REGION` | default `AWS_REGION` |
| `S3_PREFIX` | e.g. `prod` / `staging` (one bucket can serve both) |
| `S3_KMS_KEY_ID` | KMS key id / ARN; empty → SSE-S3 |
| `S3_PRESIGN_TTL_SEC` | 30–3600, default 300 |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | only for S3-compatible stores (MinIO) |

**Migration from local disk**: copy `UPLOAD_DIR` to the bucket keeping the relative keys (`aws s3 sync .data/uploads s3://<bucket>/<prefix>/ --sse aws:kms --sse-kms-key-id <key>`), then `db.files.updateMany({provider:'local'}, {$set:{provider:'s3'}})` (the presigned-link route only signs files whose `provider` matches the active storage).

**Cost**: S3 Standard ≈ US$0.025 per GB-month in Mumbai + requests (fractions of a cent per 1,000); KMS ≈ US$1 per key-month + US$0.03 per 10,000 requests. Tens of GB of documents → under US$5/month.

## OCR — AWS Textract (`OCR_PROVIDER=textract`)

Used by WLA statement / TDS letter / chargeback-file intake to **suggest** fields; every value is still confirmed by a person (`requiresConfirmation: true`). Uses the synchronous AnalyzeDocument API with the FORMS feature: PNG, JPEG, single-page PDF / TIFF up to 10 MB. Text files (CSV / TXT / EML), multi-page PDFs and any Textract error fall back to the development parser (the response notes say so).

**What the client provides**: Textract enabled in the AWS account (available in `ap-south-1`), IAM permission `textract:AnalyzeDocument` on the instance role. Documents are processed by AWS in the selected region — confirm this is acceptable under the client's data-handling policy (bank statements contain account numbers).

| Variable | Notes |
|---|---|
| `OCR_PROVIDER=textract` | |
| `TEXTRACT_REGION` | default `AWS_REGION` |

**Cost**: AnalyzeDocument with FORMS ≈ US$0.05 per page (DetectDocumentText alone ≈ US$0.0015 per page). ~1,000 statements a month → ≈ US$50/month. If that is too much, the FORMS feature can be dropped in `ocr.ts` (plain text + our regex extraction).

## Bank payouts — RazorpayX (`BANK_PAYOUT_PROVIDER=razorpayx`) — skeleton

The development bank (default) produces the NEFT bulk CSV that Finance can upload to the bank portal manually — that remains a valid production mode. The RazorpayX implementation creates one payout per released line (`POST /v1/payouts` with an inline fund account) and sends `X-Payout-Idempotency` = SHA-256 of (batch, line, attempt, amount, beneficiary, value date, mode): retrying a release never pays twice, while a deliberate re-release of a failed line (attempt 2) gets a new key. Status comes from polling (`POST /payout/batches/:id/bank-status/sync`) and from the webhook below. **Before enabling**: run end-to-end on RazorpayX test mode and verify request fields against the current RazorpayX API reference.

**Bank status webhook** — `POST /api/v1/webhooks/bank-payout` (no user session; HMAC-verified over the raw body):
- RazorpayX: configure the webhook URL in the RazorpayX dashboard with secret = `BANK_WEBHOOK_SECRET`, events `payout.processed`, `payout.reversed`, `payout.failed`, `payout.rejected`, `payout.updated`; verified with `X-Razorpay-Signature` = hex HMAC-SHA256(body).
- Generic / bank host-to-host gateway (and the dev bank): headers `X-Bank-Timestamp: <unix seconds>` and `X-Bank-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`, timestamp within `BANK_WEBHOOK_TOLERANCE_SEC` (replay protection); body `{ "results": [{ "ref": "<lineId>", "status": "Credited|Failed|Pending", "utr": "…", "reason": "…" }] }`.
- Responses: 503 when no secret is configured, 401 on a bad / missing / stale signature, 200 with `{ received, applied, skipped, unknownRefs }`. Applying is idempotent (reconciled lines are skipped), so provider retries are safe. The authenticated manual route `POST /payout/batches/:id/bank-status` stays for statuses keyed in from bank statements.

**What the client provides**: RazorpayX account (current account or RazorpayX Lite), KYC completed, API key id + secret, the debit account number, webhook secret; IP whitelisting of the server's Elastic IP if RazorpayX requires it.

| Variable | Notes |
|---|---|
| `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER` | required for `razorpayx` |
| `RAZORPAYX_BASE_URL` | default `https://api.razorpay.com/v1` |
| `BANK_WEBHOOK_SECRET` | ≥ 16 chars; required in production with a real bank provider |
| `BANK_WEBHOOK_TOLERANCE_SEC` | default 300 |

**Cost**: RazorpayX charges per payout (roughly ₹2–₹10 + GST per NEFT / IMPS payout depending on amount slab) — confirm the commercial agreement. ~1,300 monthly franchise payouts → on the order of ₹5,000–15,000/month.

## GST e-invoicing — HTTP GSP (`GSP_PROVIDER=http`) — skeleton

Generates / cancels IRNs through a GST Suvidha Provider. GSPs differ in URL paths, header names and envelopes; most accept plain JSON and handle the IRP's encryption themselves, so paths and credentials are configurable and responses are read leniently (`Irn`, `AckNo`, `AckDt`, `SignedQRCode`, at the top level or under `data` / `result`). The payload carries the NIC schema 1.1 core (document, seller / buyer GSTIN, values). **Before go-live**: the IRP also requires seller / buyer addresses and an `ItemList` (HSN/SAC, quantities, rates) — extend `EInvoiceRequest` and `toNicPayload` with the chosen GSP's sandbox.

**What the client provides**: GSP contract (e.g. ClearTax, Masters India, IRIS), sandbox + production API credentials, the e-invoice API user created on the IRP portal for each GSTIN, the list of GSTINs.

| Variable | Notes |
|---|---|
| `GSP_BASE_URL` | required for `http` |
| `GSP_AUTH_PATH`, `GSP_IRN_PATH`, `GSP_CANCEL_PATH` | per GSP documentation |
| `GSP_CLIENT_ID`, `GSP_CLIENT_SECRET`, `GSP_USERNAME`, `GSP_PASSWORD`, `GSP_GSTIN` | GSP / IRP API credentials |
| `GSP_TIMEOUT_MS` | default 20 s |

**Cost**: varies by GSP — typically a per-IRN fee or an annual subscription per GSTIN.

---

## Operations-related variables (not providers)

| Variable | Default | Notes |
|---|---|---|
| `METRICS_TOKEN` | unset | ≥ 16 chars; enables `GET /metrics` (Prometheus) with `Authorization: Bearer <token>` |
| `AUDIT_RETENTION_DAYS` | `0` | 0 → security policy `auditRetentionDays` (2555 days); older audit entries are archived to `audit_logs_archive`, then removed |
| `AUDIT_RETENTION_CRON` | `30 2 * * *` | IST |
| `CHARGEBACK_REMINDERS_FRANCHISE` | `3` | reminders to the franchise inside the 24 h response window (evenly spaced: +6 h, +12 h, +18 h) |
| `CHARGEBACK_REMINDERS_CRM` | `2` | reminders to the CRM owner of the case (+8 h, +16 h) |

## Testing

`tests/integrations.test.ts` covers provider selection, required-key and production checks, request shapes (MSG91, Twilio, SES, S3, RazorpayX, GSP) with mocked `fetch` / SDK clients, offline S3 presigning, Textract block parsing and HMAC verification. No test opens a network connection.
