# Dexter India ERP — API (Phase 1)

Base URL: `http://localhost:4310/api/v1` · JSON in / JSON out · 129 endpoints.

## Conventions

- **Auth**: `Authorization: Bearer <accessToken>` on everything except `/health` and the public `/auth/*` steps. A token is only valid while its server session is live (not revoked, not idle > `sessionIdleMinutes`).
- **Errors**: always `{ "error": { "code": "SOME_CODE", "message": "…", "details": … } }`. Common codes: `VALIDATION_ERROR` (400), `UNAUTHENTICATED` / `TOKEN_EXPIRED` / `SESSION_IDLE` / `LOGGED_IN_ELSEWHERE` / `SESSION_REVOKED` (401), `FORBIDDEN` / `ROLE_REQUIRED` / `MASTER_DATA_HIDDEN` / `MASTER_DATA_PART` / `FRANCHISEE_SELF_SERVICE_ONLY` / `MAKER_CHECKER` (403), `NOT_FOUND` (404), `CONFLICT` / `DUPLICATE` / `INVALID_STAGE` / `INVALID_STATE` (409), `ACCOUNT_LOCKED` (423), `OTP_RESTRICTED` / `RATE_LIMITED` (429).
- **Lists**: `?page=1&limit=25&sort=-field&q=text` plus per-endpoint filters → `{ items, page, limit, total, pages }`.
- **Request id**: every response carries `X-Request-Id` (an incoming one is honoured). Optional `X-Device-Id` is recorded in audit entries.
- **Audit**: every POST/PUT/PATCH/DELETE is audited (entity-level entry with before/after diff from the service, or a request-level entry; denied / failed requests always get a `failure` entry).

### How rights are checked

| Guard | Meaning |
|---|---|
| `right(Module, Action)` | module rule for the role **AND** the role's global action right (frontend `canIn`). Super Admin always passes. Modules: Legal, Finance, Onboarding, Franchise, Tasks, Reports, HRMS, Email, Broadcast, Users, Complaints, Setup. |
| `action(Action)` | global action right only (frontend `can`). |
| `secAdmin` | Super Admin or Admin (routeBlock: security administration). |
| `SA` | Super Admin only. |
| `master(parts)` | Master Data access (`MASTER_ACCESS`): `full` always passes; listed parts (`project` / `finance` / `legal`) pass; `none` (Sub-Admin, Operations, MIS, Field, Engineer, Franchisee) is refused. Responses are field-projected per part. |
| `staff` | Franchisee users are refused (they only get `/my/*`, `/notifications`, `/files`, `/categories`, `/rbac/me`, `/auth/*`). |
| `franchisee` | Franchisee role only; results filtered to the user's own franchise. |
| `auth` | any signed-in user. |

Maker-checker (`MAKER_CHECKER`): the creator / submitter of a record can never verify or approve it (transfers, exits, account mapping, payout mapping, legal verification, device approval of one's own device). For three-step records (create → verify → approve: CBR / Cash Loading, ALF disbursement) the final approver must also differ from the **verifier** — for every role, Super Admin included.

## Health

| Method | Path | Access |
|---|---|---|
| GET | `/health` | public — `{status, db, version, time}` (503 when the DB is down) |
| GET | `/health/ready` | public — readiness: DB ping `{status: ready|not-ready, db: {ok, pingMs | error}}` (503 when not ready) |
| GET | `/metrics` (no API prefix) | `Authorization: Bearer <METRICS_TOKEN>` — Prometheus text; 404 when `METRICS_TOKEN` is unset |
| POST | `/webhooks/bank-payout` | no session — HMAC-signed bank status callback (`X-Bank-Signature` + `X-Bank-Timestamp`, or `X-Razorpay-Signature`); see docs/INTEGRATIONS.md |

## Auth (`/auth`) — rate-limited (per IP **and** per identity)

Public steps are limited per client IP (`AUTH_RATE_LIMIT_MAX` / window) and per account (`AUTH_IDENTITY_RATE_LIMIT_MAX`, keyed by normalised email / mobile or the login challenge id) → 429 `RATE_LIMITED`. OTP checks count the attempt atomically before comparing, so parallel guesses cannot exceed `otpVerifyAttempts`; a code is accepted once and a login challenge yields one session.

Login is a step machine (frontend `pages/auth/flow.ts`): password → MFA OTP → device check → single-session check → forced password change → tokens. Each step returns `{ step, challengeId, … }`; the last returns `{ step: "done", accessToken, refreshToken, expiresIn, sessionId, idleTimeoutMinutes, user, rights }`. Steps: `mfa`, `device_verification`, `session_conflict` (only when policy `secondSystem = "Approved Session Transfer"`), `password_change`, `done`.

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/auth/captcha` | public | dev provider: `{provider: "dev", captchaId, question}`; Turnstile / reCAPTCHA (`CAPTCHA_PROVIDER`): `{provider, siteKey}` — the widget token is sent as `captchaAnswer`. Required after `captchaAfterAttempts` failures. The arithmetic question is a **development placeholder** |
| GET | `/auth/password-policy` | public | current password rules |
| POST | `/auth/password-policy/check` | public | `{password}` → `{failures[]}` |
| POST | `/auth/login` | public | `{identity (email or mobile), password, deviceId, deviceName?, platform?, location?, rooted?, captchaId?, captchaAnswer?}`. 401 `INVALID_CREDENTIALS` (+`attemptsLeft`, `captchaRequired`), 400 `CAPTCHA_REQUIRED`/`CAPTCHA_INVALID`, 423 `ACCOUNT_LOCKED` (**only when the password is correct** — the attempt that locks the account and wrong passwords on a locked account answer 401 `INVALID_CREDENTIALS`), 403 `ACCOUNT_INACTIVE`. Lockout is temporary: `lockoutMinutes` (default 30) doubled per consecutive lockout, max 24 h; 0 = until an Admin unlocks |
| POST | `/auth/otp-login/start` | public | OTP-only sign-in: `{identity, deviceId, deviceName?, platform?, location?, rooted?}` → `{step: "otp_login", challengeId, otp}`. Allowed per role by `allowOtpOnlyLogin` (default: Franchisee only) — else 403 `OTP_LOGIN_NOT_ALLOWED`; 423 `ACCOUNT_LOCKED`, 403 `ACCOUNT_BLOCKED` / `ACCOUNT_INACTIVE`. Unknown identities get an indistinguishable decoy (no challenge) |
| POST | `/auth/otp-login/verify` | public | `{challengeId, code}` → the normal remaining steps (device check, single session, forced password change, tokens). Wrong codes also count towards `maxFailedAttempts` (lock → 423); `details.accountAttemptsLeft`. Resend: `/auth/otp/resend {purpose: "login"}` |
| POST | `/auth/mfa/verify` | public | `{challengeId, code}` — 400 `OTP_INVALID` (+`attemptsLeft`) / `OTP_EXPIRED` / `OTP_USED`, 429 `OTP_RESTRICTED` |
| POST | `/auth/device/verify` | public | `{challengeId, code}` new-device OTP. 403 `DEVICE_APPROVAL_PENDING` (field roles), `DEVICE_REJECTED`, `DEVICE_ROOTED` |
| POST | `/auth/otp/resend` | public | `{challengeId, purpose: mfa\|device}` (resend limit) |
| POST | `/auth/session/transfer` | public | `{challengeId}` confirm transfer from the other system |
| POST | `/auth/password/change-on-login` | public | `{challengeId, newPassword}` (policy + history) |
| POST | `/auth/refresh` | public | `{refreshToken}` → rotated pair (atomic compare-and-swap). Re-use of an old token — including two concurrent uses of the same token — revokes the session (`REFRESH_REUSE`) |
| POST | `/auth/password/forgot` | public | `{identity}` → always `{sent: true, message}` (same shape for unknown / inactive / active accounts; no channel or masked address); OTP by email/SMS |
| POST | `/auth/password/reset` | public | `{identity, code, newPassword}` — ends all sessions; a successful reset also **unlocks** a locked account. Every failure is 400 `OTP_INVALID` "Invalid or expired code"; wrong codes count per code (`otpVerifyAttempts`) and towards the account's `maxFailedAttempts` |
| POST | `/auth/logout` | auth | 204 |
| GET | `/auth/me` | auth | user, effective rights, session, watermark text |
| POST | `/auth/password/change` | auth | `{currentPassword, newPassword}` — ends the user's other sessions |
| POST | `/auth/heartbeat` | auth | keeps the idle timer alive |

## RBAC (`/rbac`)

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/rbac/me` | auth | effective global actions, per-module actions, masterAccess, dataScope, opsRole |
| GET | `/rbac/meta` | secAdmin | roles, actions, modules, access levels, ops lists |
| GET | `/rbac/roles` | secAdmin | 12 roles with global actions, masterAccess, dataScope |
| PUT | `/rbac/roles/:role/actions` | secAdmin | `{actions[]}` (Super Admin is fixed) — audited |
| PATCH | `/rbac/roles/:role` | secAdmin | `{masterAccess?, dataScope?}` — audited |
| GET | `/rbac/module-rights` | secAdmin | module × role matrix |
| PUT | `/rbac/module-rights/:module/:role` | secAdmin | `{actions[]}` — audited |
| POST | `/rbac/reset-defaults` | secAdmin | re-seed from frontend defaults — audited |
| GET | `/rbac/ops` | secAdmin | Operations permission matrix, employee ops roles, overrides |
| PUT | `/rbac/ops/matrix/:module/:opsRole` | secAdmin | `{actions[]}` |
| PUT | `/rbac/ops/user-roles/:employeeId` | secAdmin | `{roles[]}` |
| POST | `/rbac/ops/overrides` | secAdmin | `{employeeId, module, action, effect: Grant\|Revoke, reason}` |

## Security administration (`/security`) — staff + secAdmin

| Method | Path | Notes |
|---|---|---|
| GET | `/security/settings` | full SecuritySettings document |
| PATCH | `/security/settings` | partial update (validated ranges; OTP validity max 5 min) — audited. `allowOtpOnlyLogin: {<role>: boolean}` controls OTP-only sign-in (missing settings fall back to the defaults) |
| POST | `/security/users/:userId/unlock` | `{reason?}` clears lock / failed attempts / OTP restriction |
| GET | `/security/devices` | filters `userId`, `status` |
| POST | `/security/devices/:deviceId/approve` | maker-checker (not own device) |
| POST | `/security/devices/:deviceId/reject` | |
| POST | `/security/devices/:deviceId/deactivate` | also ends sessions on that device |
| GET | `/security/sessions` | filters `userId`, `status` |
| POST | `/security/sessions/:sessionId/terminate` | |
| GET | `/security/login-events` | filters `userId`, `status` |
| GET | `/security/alerts` | filters `status`, `severity`, `userId` |
| PATCH | `/security/alerts/:alertId` | `{status: Acknowledged\|Resolved}` |

## Audit (`/audit`) — staff + secAdmin, read-only

| Method | Path | Notes |
|---|---|---|
| GET | `/audit` | filters `category (data\|security\|request\|workflow)`, `entity`, `ref`, `userId`, `outcome`, `from`, `to`, `q` |
| GET | `/audit/:id` | one entry incl. `before`, `after`, `diff[]` |

## Users (`/users`) & Employees (`/employees`) — staff

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/users` | right(Users, View) | filters `role`, `status`, `franchiseId` |
| GET | `/users/:userId` | right(Users, View) | |
| POST | `/users` | right(Users, Create) | returns a one-time `temporaryPassword`; must change at first login. Only SA grants Super Admin; only SA/Admin grant admin roles; Franchisee needs `franchiseId`; an `employeeId` already linked to a login → 409 `EMPLOYEE_LINKED` |
| PATCH | `/users/:userId` | right(Users, Edit) | Accounts with role Admin / Super Admin: SA / Admin only (SA accounts: SA only) — `ROLE_ESCALATION`. Privileged fields `role, employeeId, franchiseId, mfaMethod`: SA / Admin only (`PRIVILEGED_FIELD`). Nobody changes their own role / employee link (`SELF_ROLE_CHANGE`, `SELF_EMPLOYEE_CHANGE`); an employee already linked to another login → 409 `EMPLOYEE_LINKED`. Sign-in contact (`email`, `mobile`): SA / Admin only (`CONTACT_CHANGE_RESTRICTED`); on another user it ends all their sessions (`sessionsEnded`), raises a High `Contact change` security alert and notifies the previous email / mobile. Role change revokes the user's sessions |
| POST | `/users/:userId/disable` | secAdmin | ends sessions |
| POST | `/users/:userId/enable` | secAdmin | |
| POST | `/users/:userId/reset-password` | secAdmin | one-time temporary password |
| POST | `/users/:userId/block` | secAdmin | `{reason}` (mandatory) → status **Blocked** (distinct from Locked / Disabled); ends sessions (`USER_BLOCKED`); sign-in refused with 403 `ACCOUNT_BLOCKED`; `/enable` refuses a blocked user (`USE_UNBLOCK`) |
| POST | `/users/:userId/unblock` | secAdmin | `{reason}` → Active, failed attempts reset |
| POST | `/users/:userId/mfa/reset` | secAdmin | `{reason, mfaMethod?}` clears the MFA enrolment + pending OTP chains / OTP restriction, ends sessions (`MFA_RESET`). The next sign-in always asks for the OTP (even when `mfaRequired` is off for the role); completing it re-enrols. Not on oneself; only SA resets an SA |
| GET | `/employees` | right(Users, View) | filters `department`, `status`, `reportsTo` |
| GET | `/employees/picker` | staff | people picker for any staff role: `?q&department&limit` → `{items: [{employeeId, name, designation, department, status}]}`, Active only |
| GET | `/employees/tree` | right(Users, View) | org tree |
| GET | `/employees/:employeeId` | right(Users, View) | incl. emailHistory, reportsToHistory |
| GET | `/employees/:employeeId/chain` | right(Users, View) | L1..L5 recipient / escalation chain (follows replacements) |
| POST | `/employees` | right(Users, Create) | |
| PATCH | `/employees/:employeeId` | right(Users, Edit) | reportsTo (cycle-checked, history), email (history) |
| POST | `/employees/:employeeId/exit` | right(Users, Edit) | `{replacementId, reason}` — reportees, module ownership, approver role and open tasks move to the replacement; linked login disabled |

## Franchises (`/franchises`) — staff

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/franchises` | right(Franchise, View) | filters `tier`, `state`, `status`, `kyc`, `parentId`, `q` (data-scope filtered) |
| GET | `/franchises/stats` | right(Franchise, View) | counts / ATMs by tier × status |
| GET | `/franchises/:frId` | right(Franchise, View) | |
| GET | `/franchises/:frId/children` | right(Franchise, View) | direct children |
| GET | `/franchises/:frId/history` | right(Franchise, View) | mapping / entity / status history |
| POST | `/franchises` | right(Franchise, Create) | tier-checked parent (SMF→Company; MF→SMF/Company; FR→MF/TL/Company/SMF); status `Pending Approval` |
| PATCH | `/franchises/:frId` | right(Franchise, Edit) | entity change kept in entityHistory |
| POST | `/franchises/:frId/status` | right(Franchise, Approve) | `{status, reason}` — allowed transitions only; `Exited` only via exits |
| POST | `/franchises/:frId/remap` | right(Franchise, Approve) | `{parent, reason}` — old mapping kept in mappingHistory |

## Site Master (`/sites`) — staff + Master Data access

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/sites` | master(project, finance, legal) | filters `frId`, `state`, `siteType`, `installation`, `operational`, `q`; projected per part |
| GET | `/sites/overview` | master(full) | Admin / Project Head analytics |
| GET | `/sites/pending-activities` | master(any part) | `dept?`, `frId?` — only steps of the caller's part |
| GET | `/sites/by-atm/:atmId` | master(any part) | ATM-ID auto-fetch |
| GET | `/sites/:siteId` | master(any part) | `{access, site}` |
| POST | `/sites` | master(project) + action(Create) | manual unique Site ID, unique ATM ID (`ATM_ID_TAKEN`), FR-tier franchise only; emits workflow |
| PATCH | `/sites/:siteId` | master(project) + action(Edit) | base fields (ATM ID uniqueness re-checked) |
| PUT | `/sites/:siteId/account` | master(finance) + action(Edit) | previous mapping → accountHistory; approval Pending |
| POST | `/sites/:siteId/account/decision` | master(finance) + action(Approve) | `{decision: Approved\|Rejected}` — maker-checker |
| POST | `/sites/:siteId/account/settlement` | master(finance) + action(Edit) | `{status: Active\|Pending\|Stopped, reason}` → `settlementRequest` (one open request; Active needs an approved account mapping: `ACCOUNT_NOT_APPROVED`; `NO_CHANGE`, `PENDING_EXISTS`) |
| POST | `/sites/:siteId/account/settlement/decision` | master(finance) + action(Approve) | `{decision, remark?}` — maker-checker (`MAKER_CHECKER`); reject needs a remark; applied change kept in `settlementHistory`; workflow Submit / Approve / Reject (`<siteId>/settlement`) |
| PUT | `/sites/:siteId/payout` | master(finance) + action(Edit) | `{bank, accountNo, ifsc}` → **202**, stored as `payoutRequest` (status Pending; one open request — `PENDING_EXISTS`); the current mapping stays in force; Medium security alert `Payout account change` |
| POST | `/sites/:siteId/payout/decision` | master(finance) + action(Approve) | `{decision: Approved\|Rejected, remark?}` — maker-checker (`MAKER_CHECKER`), reject needs a remark; approval → `payout.status Mapped` (+`requestedBy`, `approvedBy`), previous → payoutHistory. Payout mapping changes coming from an **approved** Finance A/C change request / payout account mapping are applied directly (`approvedVia`) |
| PUT | `/sites/:siteId/engineer` | master(project) + action(Assign) | previous → engineerHistory |
| PUT | `/sites/:siteId/manager` | master(project) + action(Assign) | previous → managerHistory |
| PUT | `/sites/:siteId/tis` | master(project) + action(Edit) | |
| PATCH | `/sites/:siteId/steps/:key` | master(any part) + action(Edit) | own department's steps only (`STEP_NOT_ALLOWED`) |
| PATCH | `/sites/:siteId/legal/:doc` | master(legal) + action(Edit) | LOI / Affidavit / Agreement / KYC / PVC; final needs uploaded + verified; uploader cannot verify |

## Category masters (`/categories`)

| Method | Path | Access |
|---|---|---|
| GET | `/categories` | auth — all 7 lists |
| GET | `/categories/:key` | auth |
| POST | `/categories/:key` | master(full) + action(Create) |
| POST | `/categories/:key/:code/toggle` | master(full) + action(Edit) |

## Transfers (`/transfers`) & Exits (`/exits`) — staff

Stages: 0 Transfer Request → 1 NOC Submission → 2 New Parent Acceptance → 3 CRM / Admin Verification → 4 Final Approval (Super Admin) → 5 New Mapping → 6 History Preserved.

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/transfers/meta` | staff | types, scopes, stages, statuses |
| GET | `/transfers` | right(Franchise, View) | filters `status`, `type`, `subjectId` |
| GET | `/transfers/:transferId` | right(Franchise, View) | |
| POST | `/transfers` | right(Franchise, Create) | `{type, subjectIds, scope, next{kind,id}, siteIds?, targetFrId?, reason, effectiveDate, …}`; one open transfer per franchise |
| POST | `/transfers/:id/noc` | right(Franchise, Edit) | stage 1 → 2 |
| POST | `/transfers/:id/noc-override` | SA | skip NOC with reason |
| POST | `/transfers/:id/accept` | right(Franchise, Edit) | stage 2 → 3 |
| POST | `/transfers/:id/verify` | right(Franchise, Approve) | stage 3 → 4, maker-checker |
| POST | `/transfers/:id/approve` | **SA** | stage 4 → Completed; remaps subjects / network / selected sites in one transaction; history preserved; maker-checker |
| POST | `/transfers/:id/reject` | right(Franchise, Reject) | maker-checker |
| GET | `/exits` | right(Franchise, View) | filters `status`, `frId` |
| GET | `/exits/:exitId` | right(Franchise, View) | |
| POST | `/exits` | right(Franchise, Create) | `{frId, reason, networkTo?}` |
| PATCH | `/exits/:exitId/checklist` | right(Franchise, Edit) | settlementCleared / documentsReturned / nocIssued |
| POST | `/exits/:exitId/approve` | **SA** | checklist complete; network remapped; franchise → Exited; maker-checker |
| POST | `/exits/:exitId/reject` | right(Franchise, Reject) | maker-checker |

## Workflow (`/workflow`) — staff

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/workflow/templates/variables` | staff | template variables |
| GET | `/workflow/templates` | right(Setup, View) | filters `module`, `event`, `status` |
| GET | `/workflow/templates/:code` | right(Setup, View) | |
| GET | `/workflow/templates/:code/versions` | right(Setup, View) | version history |
| POST | `/workflow/templates` | right(Setup, Create) | |
| PATCH | `/workflow/templates/:code` | right(Setup, Edit) | content change → new version |
| POST | `/workflow/templates/:code/status` | right(Setup, Edit) | GENERIC_* cannot be deactivated |
| POST | `/workflow/templates/:code/restore` | right(Setup, Edit) | `{version}` → new version |
| POST | `/workflow/templates/:code/preview` | right(Setup, View) | `{vars}` |
| POST | `/workflow/events` | right(Tasks, Create) | emitWorkflow: `{module, event, refId, vars?, nextAction?, frId?, franchiseEmail?}` |
| GET | `/workflow/tasks` | right(Tasks, View) | filters `status`, `module`, `assignedTo`, `refId`, `mine` |
| GET | `/workflow/tasks/:taskId` | right(Tasks, View) | |
| PATCH | `/workflow/tasks/:taskId` | right(Tasks, Edit) | status In Progress / Cancelled, remarks, dueAt, priority |
| POST | `/workflow/tasks/:taskId/assign` | right(Tasks, Assign) | `{assignedTo, reason}` (reason 3–500 chars; optional for v1 compatibility, the v2 dialog always sends it) |
| POST | `/workflow/tasks/:taskId/complete` | right(Tasks, Close) | |
| GET | `/workflow/emails` | right(Email, View) | email log |
| GET | `/workflow/config` | right(Setup, View) | escalation ladder, module owners, approver |
| PATCH | `/workflow/config` | secAdmin | |
| POST | `/workflow/escalations/run` | secAdmin | run the escalation scan now (also every 15 min by cron) |

## Notifications, self-service, files

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/notifications` | auth | own in-app notifications, `unread=true` |
| POST | `/notifications/:id/read` | auth | |
| POST | `/notifications/read-all` | auth | |
| GET | `/my/franchise` | franchisee | own franchise |
| GET | `/my/sites` | franchisee | own sites (no account / legal data) |
| GET | `/my/sites/:siteId` | franchisee | 404 for other franchises' sites |
| POST | `/files` | auth + action(Create or Edit) | multipart `file` + `purpose?`, `entity?`, `ref?`. Types per purpose (magic bytes always checked, `FILE_CONTENT_MISMATCH`): default PDF / JPG / PNG; `wla-statement`, `wla`, `txn-data`, `transaction-data`, `tds`, `payout-file` add CSV (UTF-8 text with a delimiter) and XLSX (OOXML zip); `complaint-evidence`, `complaint-video`, `evidence` add MP4 (`ftyp` box) up to `UPLOAD_VIDEO_MAX_MB` (default 50) — everything else ≤ `UPLOAD_MAX_MB`. Wrong type for the purpose → `FILE_TYPE_NOT_ALLOWED`, too big → `FILE_TOO_LARGE` |
| GET | `/my/devices/push-tokens` | auth (any role) | own registered push tokens (masked) |
| POST | `/my/devices/push-token` | auth (any role) | `{token, platform: Android\|iOS\|Web, deviceId?, appVersion?}` — upsert (201 new / 200 refresh); a token re-registered by another user moves to that user. Pushes go to registered tokens; users without a token fall back to the `user:<userId>` topic |
| DELETE | `/my/devices/push-token` | auth (any role) | `{token}` (or `?token=`) → 204; no token → unregister all own tokens |
| GET | `/my/finance/summary` · `/my/finance/:kind` · `/my/finance/:kind/:id` | franchisee | own franchise's GST invoices / CLF / security deposits / A/C change requests (`kind`: `gst-invoices`, `clf`, `security-deposits`, `ac-change-requests`) |
| POST | `/my/finance/:kind` | franchisee | submit into the **same** Finance register the staff use, directly **Submitted** (workflow Submit fires; Finance checker approves). Site must be own (404 otherwise); attachments must be own uploads (`UNKNOWN_FILE`); staff-only fields (deductions, invoice / payment status, SD status / refunds, existing particulars) are refused (`VALIDATION_ERROR`) |
| GET | `/files/:fileId` | file access (below) | metadata |
| GET | `/files/:fileId/download` | file access | |
| GET | `/files/:fileId/url` | file access | `{url, expiresAt, direct}` — S3 presigned GET (`S3_PRESIGN_TTL_SEC`, audited) when `STORAGE_PROVIDER=s3`, else the `/download` path |

**File access** (`src/modules/files/access.ts`): the uploader and security admins always; a Franchisee only files of its own franchise; other staff need a document right (Download, Create, Edit or Approve — plain View is not enough) in the module that **owns** the file, resolved from its `entity` (sent at upload, or bound when a record first references the file — Finance registers, payout records, CBR / Cash Loading / EOD documents, HRMS receipts) and else its `purpose`: Finance (or payout roles), Legal (or Master Data legal), Site / installation (Master Data access), Onboarding, Franchise / transfers / exits, HRMS (Approve), Tasks, Complaints, the Operations module of chargebacks / disputes / TDS / WLA / courier / EOD / CBR / Cash Loading / transaction data. Files with an unknown owner: uploader + security admins only (others 404). Denied with a known owner → 403 `FILE_FORBIDDEN`. New file ids are non-guessable `FIL-<12 base32>`; older sequential ids keep working.

## Response conventions added in Phase 4b

- Mutation responses (POST / PUT / PATCH / DELETE) never include Mongo `_id` on objects that carry their own business id (`…Id`, `…No`, `code`) — `middleware/stripIds.ts`. GET responses are unchanged.
- History entries of the Operations records (`hist`) may carry a structured `diff: [{field, from, to}]` (FTD edits, chargeback re-verification, complaint edits).

See also: docs/api/finance.md (payout line hold, resolution reopen, plan re-activation, BM site edits, drafts, `/my/finance`), docs/api/business.md (onboarding → network, HRMS leave / regularisation), docs/api/operations-a.md / operations-b.md (operations gaps).

## Small items (2026-11)

| Method | Path | Who | Notes (details in docs/api/*.md) |
|---|---|---|---|
| POST | `/eod/records/:id/correct` | ops `Approve` / `Control` on Routine / Cash Audit EOD (Admin, SA) | Controlled correction of an approved (locked) EOD: `{changes, reason}` → re-validated, `version` +1, `versions[]` snapshot, `corrections[]`, ledger amount follow-up, workflow `Approve`, audit. Creator / submitter cannot correct (`MAKER_CHECKER`). operations-a.md §4 |
| POST | `/wla-statements/:id/withdraw` | uploader (franchise for its own franchise / staff who uploaded on behalf) | `{reason}` while not processed → `Withdrawn`; audited, access-logged (`Withdraw`), task closed; replace via `replacingId` or a fresh upload. operations-b.md |
| POST | `/broadcasts/:id/decision` | right(Broadcast, Approve) | `Approve` now stores status `Approved` + `approvedBy/At` before → `Published` (instant) / `Scheduled`; history shows both. business.md |
| POST | `/hrms/attendance/regularisations` | right(HRMS, Create) | `punchIn` / `punchOut`: ISO with any offset or IST local `YYYY-MM-DDTHH:mm`; same IST day, out > in. business.md |
| POST | `/alf/records` | ops ALF `Request` / `Verify` / `Approve` (CRM, Admin, SA) | Staff raise on behalf of a franchise with mandatory `onBehalfReason` (+ optional `frId`); raiser cannot verify. operations-a.md §3 |
