# Operations B API

Base path `/api/v1`, bearer token required. Money is always **integer paise**. Every ATM / Site reference is validated against the Site Master (`SITE_NOT_FOUND`). Franchisee users are scoped to their own franchise (other franchises' records answer 404). Guards use the Operations permission matrix (`rbac/defaults.ts defaultOpsMatrix` + `RBAC_TO_OPS`) — `TODO(opsperm)`: switch to `requireOps` when `src/modules/opsperm` lands. Complaints use the RBAC `Complaints` module rights for staff. Errors: `{ error: { code, message, details } }`.

Files (PDF / JPG / PNG) are uploaded first through `POST /files` and referenced by `fileId`.

## Phase 4b additions

* **Files**: `/files` accepts CSV / XLSX for the purposes `wla-statement`, `txn-data` (and `wla`, `transaction-data`, `tds`, `payout-file`) and MP4 video for `complaint-evidence` (larger limit `UPLOAD_VIDEO_MAX_MB`, default 50 MB); magic bytes always checked.
* **WLA / TDS access log**: `GET /wla-statements/:id/access-log`, `GET /tds-letters/:id/access-log` (staff; `{total, views, downloads, items}`, newest first) — reading it does **not** add a View entry.
* **FTD edit**: `PATCH /disputes/failed-txns/:id` may also change `atmId` (own sites for a franchise; site / franchise / funding / machine type follow), `machineType` and `slipFileId` — only while Draft or Returned for Correction (`LOCKED` otherwise); every edit writes `history[].diff [{field, from, to}]`.
* **Chargebacks**: `/intake` `kind` adds `Bank File` and `NPCI` (they imply the source when none is given). `verify-data` may be repeated before the franchise evidence arrives — a reason is mandatory for a re-verification (`REASON_REQUIRED`), after evidence → `ALREADY_VERIFIED`. `POST /:id/evidence` may be submitted by CRM staff (ops Verify / Process) **on behalf of** the franchise with `onBehalfReason` (mandatory) — recorded in `evidence.onBehalf / onBehalfReason`, history and audit.
* **Courier**: `POST /courier/outward/:dakId/attachments {copyFileId?, paymentProofFileId?, note?}` after dispatch; `PATCH /courier/inward/:dakId` also edits receivedAt, mode, courierCompany, docketNo (required for Courier), sender, envelope, receivedBy and the Site Master mapping; outward approval stores `approvedByName`. Seeded outward dak with charges are linked to HRMS expense claims through `addHrmsExpense` (the real implementation in `modules/hrms/api.ts`: idempotent per source + refId).
* **Complaints**: `PATCH /complaints/:id` (open complaints, reason mandatory) also edits `category` + `subcategory` (validated; department follows the new category unless given), `title`, `details`; history keeps the diff.
* **RP rolls**: `DELETE /ops-intel/rp-rolls/:id {reason}` — Super Admin / Admin, soft delete (hidden from the list / PATCH, kept in the DB, audited).

## Transaction data — `/txn-data`
| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/` | View / View Own | filters `atmId siteId frId month from to verification importBatch funding q`, paginated |
| GET | `/export.csv` | View | CSV |
| GET | `/daily?date=` | View | per-ATM rows + totals |
| GET | `/monthly?month=` | View | per-ATM month totals incl. `verifiedDays` |
| GET | `/batches` | CRM / Admin | import batches |
| GET | `/import/template.csv` | CRM / Admin | headers `atm_id, txn_date, txn_count, amount (rupees), withdrawal_count, deposit_count, non_financial_count, source_ref` |
| POST | `/import?dryRun=true` | CRM / Admin | multipart `file` (CSV / XLSX). Dry run returns per-row errors; commit stores valid rows in a batch (`TXB-…`) |
| POST | `/` | CRM / Admin | `{ atmOrSite, txnDate, txnCount, withdrawalCount?, depositCount?, nonFinancialCount?, amountPaise, sourceRef? }`; one record per ATM-day (409 `DUPLICATE_TXN`) |
| POST | `/verify` | CRM / Admin | `{ ids }` → `{ done, blocked }`; maker-checker (creator / last editor are blocked) |
| GET | `/:txnId` | View | |
| PATCH | `/:txnId` | CRM / Admin | `reason` mandatory; editing a Verified record is a correction (`version`, `versions[]`) and needs re-verification |
| POST | `/:txnId/return` | CRM / Admin | `{ reason }` |

Contract `src/modules/txndata/lookup.ts` `txnForMonth(month, atmIds?)` → `{ atmId, month, financial (withdrawals+deposits), nonFinancial, cashWithdrawalAmountPaise }[]`, **Verified data only**.

## WLA statements — `/wla-statements`
Franchise upload (mobile) or CRM on behalf → checks (readable, completed month, approved WLA account mapping, no duplicate, OCR vs confirmed values) → CRM review → Finance process.
| Method | Path | Who |
|---|---|---|
| GET | `/`, `/export.csv`, `/:id`, `/:id/download` | View (views / downloads are logged in `access[]`) |
| POST | `/ocr-preview` `{ fileId }` | Upload — OCR suggestion, `requiresConfirmation: true` |
| POST | `/` `{ site, period YYYY-MM, fileId, readable, passwordProtected?, remarks?, replacingId? }` | Franchise (own sites) / CRM |
| POST | `/:id/review` `{ decision: Accepted|Returned|Rejected, review{5 checks}, reason? }` | CRM (not the uploader). Accept needs all checks |
| POST | `/:id/process` `{ note }` | Finance (not uploader / verifier) → `Processed` (locked) |
| POST | `/:id/withdraw` `{ reason }` | Upload / Verify holders who are the uploader: a franchise user for its own franchise's statements, staff only for the ones they uploaded on behalf (`403 NOT_UPLOADER`). Allowed while `Pending Verification`, `Returned` or `Accepted` (not yet processed; else `409 INVALID_STATE`) → `Withdrawn` with `withdrawnBy / withdrawnByName / withdrawnAt / withdrawReason`; history line, `access[]` entry `Withdraw`, audit `WLA statement withdrawn`, workflow `Close` (open CRM / Finance task closed) |

Statuses: Pending Verification → Accepted → Processed; Returned (replace with `replacingId` → old one `Replaced`, new `version`); Rejected; Withdrawn (by the uploader before processing — replace it with `replacingId`, or upload the same site / month afresh: a withdrawn statement never counts as a duplicate).

## TDS letters — `/tds-letters`
| Method | Path | Who |
|---|---|---|
| GET | `/`, `/:id` | Franchise sees own **Active** docs only; staff all |
| GET | `/:id/download` | logs `{ action, channel, frId }` |
| GET | `/export.csv` | staff |
| POST | `/ocr-preview` | CRM / Finance |
| POST | `/` `{ frId, fy 2026-27, period, docType, tdsAmountPaise?, fileId, remarks?, replacingId? }` | CRM / Finance; duplicate active doc → 409 `DUPLICATE_TDS` unless `replacingId` (old → `Superseded`) |
| POST | `/:id/review` `{ note }` | Finance (not the uploader) |
| POST | `/:id/withdraw` `{ reason }` | Finance / Admin |

## Postal & Courier — `/courier` (staff only)
Writers: Operations Team, Sub-Admin (CRM), Admin. Approval of outward dak: Admin (maker-checker).
- `GET /meta`
- Address master: `GET/POST /addresses`, `PATCH /addresses/:id` (`reason` mandatory, history kept)
- Inward: `GET/POST /inward`, `GET/PATCH /inward/:id`, `POST /inward/:id/status` (Inwarded needs register, Assigned needs department+owner, Stored needs rack), `/custody`, `/scans`
- Outward: `GET/POST /outward` (address snapshot frozen at dispatch, AWB required unless By Hand, `chargesPaise`, employee-paid charges need payment proof, optional `inwardRef` marks the inward Dispatched), `POST /outward/:id/approve`, `POST /outward/:id/delivery` (`Delivered` needs `podFileId`, `Returned` needs reason), `POST /outward/:id/expense` (retry HRMS link)
- Courier charges call `hrms/api.ts addHrmsExpense({ source: 'Courier', … })`; while that returns null the outward shows `expense.status = 'Pending HRMS'`.
- `GET /export/inward.csv`, `/export/outward.csv`

## Field / failed transaction disputes — `/disputes/failed-txns`
Flow: Draft → Pending Verification → Verified (CRM) → Processed (Operations) → Approved (Admin, locked) → Sent to Bank → Resolved → Closed; Returned for Correction / Rejected.
- `GET /meta`, `GET /`, `GET /export.csv`, `GET /:id`
- `POST /` (Franchise for own sites, or CRM) `{ atmId, txnDate, rrn (12 digits), amountPaise, customerName, bankName, remarks, …, draft? }` — card number stored masked; `cashSource` from `cbr/lookup.ts findCashSource`
- `PATCH /:id` (reason, editable states only), `POST /:id/submit`
- `POST /:id/verify` (CRM, not maker), `/return`, `/process` (Ops, not maker/verifier), `/approve` (Admin, not maker/verifier/processor), `/reject`
- `POST /:id/send-to-bank` (email via the email provider), `/responses`, `/resolve`, `/close`
- `POST /:id/correction` (Admin, locked records; reason + version history)

## Chargeback disputes — `/disputes/chargebacks`
Flow: import → **Awaiting Franchise Response** (24 h window, `responseDueAt`) → (cron: **Escalated**, Critical task to EMP-004) → Evidence Submitted → Evidence Verified (CRM vs CBR for Full Funding / Cash Loading for Self Funding) → Pending Approval (Finance review) → Approved (Admin) → Submitted to Bank → Closed.
- `POST /import?dryRun=&source=&receivedAt=` multipart `file` (CSV / XLSX: fuzzy columns; TXT: email text) — rows whose ATM is not in the Site Master are rejected
- `POST /intake` `{ text, kind?, source?, dryRun? }` pasted email / manual text
- `GET /meta`, `GET /`, `GET /export.csv`, `GET /:id` (franchise view hides intake / review internals)
- `POST /:id/verify-data` `{ patch?, reason }` (CRM; changes need a reason; funding must be FF / SF)
- `POST /:id/evidence` (Franchise own) `{ txnConfirmation, eodDetails, files:[{fileId, kind}] }` — late submissions flagged
- `POST /:id/evidence-check` `{ result: Matched|Mismatch, note }` (CRM, not the submitter), `POST /:id/evidence-return` (new 24 h window)
- `POST /:id/review` (Finance) `{ decision, summary, recoveryPaise }`; escalated w/o evidence cannot be "Representment"
- `POST /:id/approve` (Admin; not importer / data verifier / evidence checker / reviewer), `POST /:id/reject-review`
- `POST /:id/submit-to-bank` `{ channel, reference }`, `/follow-ups`, `/close` `{ outcome }`, `/correction` (Admin, locked)
- Job: `disputes/jobs.ts escalateLapsedChargebacks(now)`; scheduled every 10 min with complaint SLA escalation (`startOpsBJobs`, only when `JOBS_ENABLED`).

## Complaints — `/complaints`
- `GET /meta` (categories, SLA hours Critical 24 / High 48 / Medium 72 / Low 120, departments, escalation matrix …)
- `GET /` (franchise: own; engineer: own queue), `GET /export.csv`, `GET /dashboard`, `GET /:id` (with `slaState`, `repeatCount`)
- `POST /` (staff Create or Franchise Raise for own site) — department / component default from category
- `PATCH /:id` priority / department (reason; SLA deadline recomputed)
- `POST /:id/assign` `{ employeeId }`, `/updates` (engineer only on own complaints; franchise notes), `/resolve` `{ outcome, note, downtimeH? }`, `/close` `{ hdValidation: true, frSignOff }`, `/reopen` `{ reason }` (SLA restarts)
- `GET /:id/ai` — AI advice (read-only); same visibility as `GET /:id` (franchise scope; an Engineer only for complaints they own — else 404)
- `GET /assets/:atmId` — Site Master asset + complaint / maintenance history, repeat categories, downtime
- `GET/POST /maintenance`, `POST /maintenance/:id/done`
- SLA job `runComplaintSla(now)`: L2 at breach, L3 after a further half-SLA; Critical workflow task to the escalation owner.

## Ops intel — `/ops-intel` (staff only)
- `GET /overview?ai=true|false` — counts (pending CBR / EOD / Cash Loading via defensive reads of other builds' collections, open disputes, escalated chargebacks, breached complaints, overdue tasks), rule-based facts and AI observations (`readOnly: true`; never approves)
- `GET /mis/categories` — 4 categories with report definitions
- `GET /mis/reports/:key?from&to&funding&format=json|csv` — `txn`, `field-dispute`, `chargeback` require `funding`; category 1/2 reports (`cbr`, `eod-ff`, `cash-loading`, `eod-sf`, `alf`) read other builds' collections defensively with a fixed funding model; `complaint`, `wla`, `tds`, `postal-in`, `postal-out`, `task`
- RP rolls: `GET/POST /rp-rolls`, `PATCH /rp-rolls/:id`
- HAMP: `GET /hamp` (with status summary), `POST /hamp`, `PATCH /hamp/:id`

## Providers
- `src/providers/ocr.ts` — `OcrProvider.extract({ kind, fileName, data })`; dev implementation parses file names / text (period, FY, quarter, account last 4, ATM, franchise id, amount, RRN). Always `requiresConfirmation`.
- `src/providers/ai.ts` — `AiProvider.observe(facts, counts)` / `adviseComplaint(facts)`. With `ANTHROPIC_API_KEY` set the Anthropic SDK (model `claude-sonnet-5-5`, structured JSON output, server-side refusal fallback) is used — **this sends the operational facts to the Anthropic API**; without the key a local rules-based provider runs. Swap in tests with `setAiProvider` / `setOcrProvider`.
