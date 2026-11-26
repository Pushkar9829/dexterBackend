# Dexter India ERP backend — roadmap

## Phase 1 — platform (this delivery)

Express 5 + Mongoose 8 + TypeScript; config, logging, errors, validation, pagination; transactions (`withTransaction`); auth & security (password policy, MFA OTP, lockout + CAPTCHA, device binding + approval, single session, idle timeout, rotating refresh tokens, forgot / reset / change password, admin unlock); RBAC seeded from the frontend (global actions, module rights, Master Data access, data scope, routeBlock rules, Operations matrix stored); immutable audit log; users / employees (hierarchy, exit with replacement); franchises (hierarchy, status, remap with history); Site Master (role-projected parts, account / engineer / manager / payout history, steps, legal tracking, unique ATM ID); transfers & exits (approval chain, Super Admin final approval, remap on completion); workflow engine (templates with versioning + GENERIC_* fallbacks, tasks, email log, notifications, escalation cron, maker-checker); providers (email console / SMTP, SMS console, local storage + S3 stub) and file upload; deterministic seed; tests.

## Phase 2 — Operations

Each module gets model + service + routes + tests, uses `opsCan` (Operations matrix + overrides, global right as ceiling), `emitWorkflow`, maker-checker and the common audit trail (Operations §18: createdBy / submittedBy / verifiedBy / approvedBy / returnReason / modifications / documents / bilingual acknowledgement version).

- **CBR** (Full Funding sites only) — franchise create/submit, CRM verify, Admin approve & lock.
- **Cash Loading** (Self Funding sites only) — same chain; CBR and Cash Loading never mix (`fundingOf(siteType)`).
- **ALF** — request, CRM verify, finance / operations review, approval, disbursement email.
- **EOD + OTC** — routine, cash-audit and monthly EOD, docket generation, OTC handling.
- **WLA statements** — upload, verify, finance processing.
- **TDS letters** — upload / review / franchise download.
- **Transaction data** — bulk import (CSV/XLSX), validation, read-only franchise view.
- **Postal & Courier** — address master with history, dispatch register, tracking.
- **Disputes / Chargeback** — field transaction disputes, chargeback 24 h franchise response with scheduled reminders (`scheduleStore`), bank submission.
- **Complaints** — complaint master (category / SLA / default assignee), assignment, evidence, resolution, closure, SLA escalation.

## Phase 3 — business modules

- **Legal** — document register beyond the site tracker (cheques, PVC, other docs), expiry reminders.
- **Projects / Site Installation** — configurable readiness & equipment checklists, photo evidence, Admin approval, inauguration.
- **Onboarding / KYC** — application wizard, entity documents per entity type, KYC review, approval → franchise + site creation.
- **HRMS** — attendance, leave, expenses, salary inputs; Region / Team data scopes on top of the hierarchy.
- **Tasks** — manual tasks and command centre on top of the workflow task store.
- **Broadcast** — notices / push to roles, franchises, regions with acknowledgement tracking.
- **Email** — in-app mailbox UI over the email log, template management screens.
- **Reports / MIS** — report hub, scheduled exports, DLR / financial reports (server-side aggregation pipelines).

## Phase 4 — Payout Management + Finance

- Money stored as **integer paise** everywhere (no floats); all calculations server-side, versioned rule sets.
- Payout: commission rules per plan / site type, monthly computation, holds, approvals (Payout spec §18 roles), bank file generation, reversals.
- Finance: GST (mapping, GSTR data prep), CLF, Security Deposit (collection, adjustment, refund), settlement bank, account management, expenses, salary.
- Reconciliation between WLA statements, transaction data and payouts.

## Phase 5 — real integrations

- Email: Amazon SES or company SMTP (provider already pluggable: `EMAIL_PROVIDER=smtp`).
- SMS / WhatsApp OTP and alerts (DLT-registered templates) — `SmsProvider`.
- Mobile push (FCM) for the franchise / field app.
- S3 storage with SSE-KMS + presigned URLs (replace `S3StorageStub`), antivirus scan on upload.
- OCR for KYC / documents, KYC verification APIs (PAN, Aadhaar-permitted, bank account), e-sign for agreements.
- Bank payout API, GSP for GST filing.
- AI features (forecasting, complaint triage, anomaly detection) with model / version / output logging.
- TOTP authenticator and passkeys (policy flags exist; only Email / SMS OTP are implemented), reCAPTCHA / hCaptcha provider, IP-risk / geo checks, device attestation (Play Integrity / App Attest).
- Backups / DR automation (policy fields exist), audit retention job, SIEM export.

## Open client decisions

Security policy values still marked pending in the frontend (Security §24): minimum password length, expiry days, history depth, max failed attempts, lockout minutes (0 = until Admin unlock), OTP resend / verify limits, OTP restriction window (15 min assumed), session idle minutes, access / refresh token lifetimes, device-change approval, **second-system behaviour** (frontend default "Block"; backend seeded "Replace Previous" per the Phase 1 brief — also supports "Approved Session Transfer"), audit retention, backup frequency, RPO / RTO, alert recipients. All are editable in `PATCH /security/settings`.

Other open points:
- Is Region / Team data scope needed for staff roles (which roles see which states / franchises)?
- Exit: what happens to an exiting franchise's sites (kept mapped with history today) and its open operational records?
- Transfers "FR to FR": may a franchise sit under another franchise? (Phase 1 allows MF / Team Leader / Company / SMF parents only.)
- Team Leaders are still the frontend's generated list (TL-101…108); should they become employees / users?
- Which roles may self-register devices vs. need approval (frontend rule: field roles need approval; office roles continue with a pending device).
- SMS OTP go-live (policy `smsOtpEnabled` is off until the SMS API is contracted).
- Escalation ladder hours per module (seeded 0 / 24 / 48 / 72 / 120 h for all modules).
