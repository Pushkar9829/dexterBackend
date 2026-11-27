# Operations A — cash operations API

Base: `/api/v1` (authenticated). Money is **always integer paise** (`…Paise` fields). Dates are `YYYY-MM-DD` (IST business date).
Every site reference is an ATM ID (or Site ID) validated against the Site Master. Errors use the standard `{error:{code,message,details}}` shape.

Modules: `src/modules/{opsperm,cbr,cashloading,alf,eod,forecast}` · phase file `src/modules/phases/operations.ts` · tests `tests/operations-a*.test.ts`.

## 1. Operations permissions (§17) — `/ops-permissions`

Enforcement: `requireOps(module, ...actions)` (`src/modules/opsperm/middleware.ts`) passes when the user holds **any** of the actions on the module in the §17 matrix (plus per-employee Grant/Revoke overrides) **and** the mapped global action right (`OPS_TO_GLOBAL`, the ceiling). `Control` satisfies every action; `View Own` satisfies `View`. Super Admin always passes.

Operations roles of a user: the explicit per-employee mapping (`userRoles[employeeId]`) when present, else `RBAC_TO_OPS[role]`; Franchisee → `Franchise`. The store is the phase-1 `ops_permissions` singleton (seeded from `rbac/defaults.ts`).

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/ops-permissions/me` | any | `{opsRoles, modules: {CBR: [...actions]}}` effective rights |
| GET | `/ops-permissions` | Super Admin / Admin | matrix, userRoles, overrides, meta |
| GET | `/ops-permissions/employees/:employeeId` | admin | effective rights of an employee |
| POST | `/ops-permissions/check` | admin | `{role, employeeId?, module, action}` → `{allowed}` |
| PUT | `/ops-permissions/matrix/:module/:opsRole` | admin | `{actions}` (audited) |
| PUT | `/ops-permissions/user-roles/:employeeId` | admin | `{roles}` (audited) |
| POST | `/ops-permissions/overrides` | admin | `{employeeId, module, action, effect: Grant\|Revoke, reason}` (audited) |
| DELETE | `/ops-permissions/overrides/:id` | admin | `{reason}` (audited) |
| POST | `/ops-permissions/reset` | admin | `{reason}` → defaults restored (audited) |

(The phase-1 `/rbac/ops/*` edit routes write the same store.)

## 2. CBR (Full Funding) & Cash Loading (Self Funding) masters

Two separate collections (`cbr_records`, `cash_loading_records`), one engine (`cbr/engine.ts`). **Funding separation**: CBR only for site type `FFM`, Cash Loading only for `SF` — otherwise `400 FUNDING_MISMATCH`. Ids: `CBR-<yyyy>-<nnnn>` / `CL-<yyyy>-<nnnn>`.

Flow: `Draft` → submit (bilingual ack, version `ACK-v1.0` recorded) → `Pending Verification` (CRM task) → verify → `Pending Approval` (Admin task) → approve → `Approved` + `locked` (version 1 snapshot). `return` → `Returned for Correction` (editable, resubmit). `reject` → `Rejected`. Maker-checker: creator/submitter can't verify/approve/return/reject (`403 MAKER_CHECKER`). Locked records change only by **controlled correction** (Admin `Control`): reason mandatory, `version+1`, `modifications[]` + `versions[]` snapshots, audit.

Record fields: snapshot from masters (`siteId, atmId, frId, franchiseName, atmLocation, bank, wlaAccount (masked), settlementExercise, siteType, machineType, fundingModel`), `formName, date, lastDate, amountPaise, denominations[{denomination,count}], dailyIndentPaise, cashWithdrawalPaise, openingBalancePaise (CL), remarks, documents[{fileId,name,size,…}], docHistory[], status, locked, version, channel, trail{createdBy…,acknowledgement{text,version,lang,at,by}}, statusLog[], modifications[], versions[], taskRefs[]`.
When `denominations` (100/200/500/1000/2000) are sent, `amountPaise = Σ denomination × count × 100`; a different explicit `amountPaise` → `400 DENOMINATION_MISMATCH`. Documents are `fileIds` from `POST /files`.

Staff routes — prefix `/cbr` or `/cash-loading` (Franchisee blocked):

| Method | Path | Ops right | Notes |
|---|---|---|---|
| GET | `/meta` | View | statuses, denominations, correctable fields, ack text/version |
| GET | `/check-site?atmId=` | View | funding check + snapshot |
| GET | `/records` | View | `page, limit, sort, q, status, frId, atmId, siteId, from, to, locked` |
| GET | `/records/:id`, `/records/:id/versions` | View | versions / modifications / docHistory |
| GET | `/summary`, `/daily`, `/consolidated` | View | counts by status + approved totals; day-wise totals; per-ATM totals (CL adds `balancePaise = opening + loading − withdrawal`, provisional) |
| POST | `/records` | Create | `{atmId, date, …, fileIds?, onBehalfOfFranchise?}` → Draft |
| PATCH | `/records/:id` | Create | Draft / Returned only |
| POST | `/records/:id/submit` | Submit/Create | `{lang: English\|Hindi, accepted: true}`; needs amount > 0, ≥1 document, no live duplicate ATM+date (`409 DUPLICATE_RECORD`) |
| POST | `/records/:id/verify` | Verify | `{remark?}` |
| POST | `/records/:id/return` | Verify/Approve | `{reason}` |
| POST | `/records/:id/approve` | Approve | `{remark?}` → locked |
| POST | `/records/:id/reject` | Verify (pending verification) / Approve | `{reason}` |
| POST | `/records/:id/correct` | Control | `{field, value, reason}`; fields `amountPaise, dailyIndentPaise, cashWithdrawalPaise, openingBalancePaise (CL), date, lastDate, formName, remarks` |
| POST / PUT / DELETE | `/records/:id/documents[/:fileId]` | Create/Control | upload / replace / delete; on a locked record Admin + reason → new version |

Daily denomination CBR (FFM only) — `/cbr/daily` (staff) and `/my/cbr/daily` (franchise, own sites). **Lock**: a day older than `CBR_DAILY_LOCK_DAYS` (default 2) or whose CBR master record is Approved is locked (409 `DAILY_LOCKED`, `details.reason`); staff change it only with `correctionReason` (kept in `corrections[{at, by, reason, before}]`, audited as a correction); the franchise cannot change a locked day nor overwrite a row entered by staff (`STAFF_ENTRY`; rows carry `source: Franchise|Staff`):
`GET /meta` · `GET /?atmId&siteId&frId&from&to` (with `reconcile {expectedPaise, closingPaise, diffPaise}`) · `GET /consolidated` (rows in paise + totals) · `GET /eod-summary?from&to` (upload tracker per FFM ATM per date + last counter clear; default last 7 days) · `GET /counters` · `POST /counters {atmId, clearedAt, eodAt?, remarks?}` (Create) · `GET /:atmId/:date` · `PUT /:atmId/:date {cra?, mfName?, indentNo?, eodTime?, remarks?, groups:{opening|dispensed|purge|overage|shortage|physical|replenishment|closing|switch: [5 counts|null]}, fileId?}` (Create).
Expected closing = opening − dispensed − purge + replenishment + overage − shortage.

Franchise self-service — `/my/cbr`, `/my/cash-loading` (own franchise only; Franchise ops role): `GET /records`, `GET /records/:id`, `GET /summary`, `GET /check-site`, `POST /records` (channel `Franchise App`), `PATCH /records/:id`, `POST /records/:id/submit`, `POST /records/:id/documents`, `DELETE /records/:id/documents/:fileId`.

Contract implemented: `findCashSource(atmId, date)` (`cbr/lookup.ts`) → the funding master's live record for that ATM/date (Approved preferred, never Draft/Rejected), else the CRM EOD of that date; `null` when none.

## 3. ALF — `/alf`, `/my/alf`

Self Funding sites only (linked to the Cash Loading Master). Ids `ALF-<yyyy>-<nnnn>`. Statuses `Draft, Submitted, Verified, Approved, Recovered, Closed, Rejected`.

| Method | Path | Ops right (ALF) | Notes |
|---|---|---|---|
| GET | `/alf/meta` | — | statuses, purposes |
| GET | `/alf/records`, `/alf/records/:id` | View | items carry `recoveredPaise, outstandingPaise, overdueDays` |
| GET | `/alf/kpis` | View | `requested, disbursedPaise, recoveredPaise, outstandingPaise, overdue, byStatus` |
| GET | `/alf/outstanding` | View | outstanding report + `byFranchise` |
| POST | `/alf/records` | Request / Verify / Approve | Staff raise **on behalf of a franchise** (CRM = ALF Verify, Admin = ALF Approve, Request override holders, Super Admin): `{atmId, requestDate, requestedAmountPaise, purpose, remarks?, submit?, frId?, onBehalfReason}` — `onBehalfReason` mandatory (`400 ON_BEHALF_REASON_REQUIRED`), stored as `onBehalfReason / onBehalfBy / onBehalfByName` + first `statusLog` note + audit detail; `frId` (optional) must own the ATM (`403 NOT_OWN_FRANCHISE`). Channel `Web – Authorized Entry`. The raiser cannot verify / reject it (`MAKER_CHECKER`) |
| PATCH / POST submit | `/alf/records/:id[/submit]` | Request / Verify / Approve | Draft only, and only drafts raised on behalf by staff (`403 NOT_ON_BEHALF` for a franchise's own draft) |
| POST | `/alf/records/:id/verify` | Verify/Review | maker-checker |
| POST | `/alf/records/:id/submit-email` | Verify/Review | once; fires `ALF_VERIFY` email, Admin task; stores `emailRef` |
| POST | `/alf/records/:id/approve` | Approve | `{approvedAmountPaise ≤ requested, disbursementDate, disbursementRef?, expectedRecoveryDate ≥ disbursementDate}` |
| POST | `/alf/records/:id/reject` | Verify/Approve | `{reason}` |
| POST | `/alf/records/:id/cash-loading` | Verify/Review/Approve | `{clIds}` — same-ATM, non-Draft/Rejected CL records |
| POST | `/alf/records/:id/recoveries` | Verify/Review/Approve | `{date, amountPaise ≤ outstanding, mode: Recovery\|Adjustment, clRef?, remarks}`; outstanding 0 → `Recovered` + close task |
| POST | `/alf/records/:id/close` | Approve | Recovered → Closed |

Franchise: `GET /my/alf/records[/:id]`, `GET /my/alf/kpis`, `POST /my/alf/records`, `PATCH /my/alf/records/:id`, `POST /my/alf/records/:id/submit`.

## 4. EOD — `/eod`, `/my/eod`

Routine / Cash Audit EOD for CRM machines on FFM/SF sites (ops modules `Routine EOD` / `Cash Audit EOD` chosen by record type). Ids `EOD-RT-nnnn` / `EOD-CA-nnnn`.

Stages: `Exception Review → Pending Verification → Docket Generated → OTC Generated → Vault Opened → Cash Acknowledged → Approved` (+ `Returned for Correction`, `Rejected`).

**₹40,000 rule** (frontend `COUNTER_SLIP_RULE`, mode `minimum`): counter-slip amount ≥ 4,000,000 paise passes → Pending Verification; below → `Exception Review` (Critical task); Operations `review-exception` Cleared → verification, Returned → franchise. Interpretation pending confirmation (§5.3.3) — one config object in `eod/service.ts`.

Validation (UAT 8): CRM machine only (NCR/Perto → mark), FFM/SF funding only, no future date, category mandatory for CRM + FFM, audit reason (and "Other" text) for Cash Audit, counter slip file/no/date/amount, declared cash, ack accepted, one live EOD per site + date + type, exceptional reason for CRM web creation.

**Docket + OTC**: verify (maker-checker) → docket `DKT/<yyyymmdd>/<seq>`, `EOD_DOCKET` email (`docket.emailId`), random OTC link token. OTC generated **once** via the link (`OTC-nnnnnn`, unique), linked to the EOD and docket; afterwards view-only (`409 OTC_ALREADY_GENERATED`). Vault events need the OTC; Routine allows one opening, Cash Audit many; each event verified by someone other than its recorder. Cash acknowledgement requires completeness and writes the **CBR History** (FFM) or **Cash Loading History** (SF) ledger entry. Admin approval (not submitter, not verifier) locks.

Staff (`/eod`, Franchisee blocked): `GET /meta`, `GET /records?type&stage&frId&atmId&from&to&q`, `GET /summary`, `GET /history?ledger&atmId&frId&from&to`, `GET /records/:id` (adds `completeness`), `GET /records/:id/otc` (view-only), `POST /records` (CRM exceptional: body as franchise + `exceptionalReason`; Verify + global Create), `POST /records/:id/{review-exception|verify|return|reject|events|acknowledge|approve}`, `POST /records/:id/events/:eventId/verify`, `POST /ncr-mark {atmId, date, remarks?}`, `POST /records/:id/correct` (below).

**Controlled correction** of an APPROVED (locked) EOD — `POST /eod/records/:id/correct {changes, reason}` (ops `Approve` or `Control` on the record's EOD module, i.e. Admin / Super Admin by default). `changes` (strict, any subset): `category, auditReason, auditReasonOther, declaredCashPaise, slipNo, slipDate, slipAmountPaise, cashAmountPaise, cashRemarks`; `reason` 3–500 chars. The request validations are re-run on the corrected record (category enum + mandatory for CRM + FFM, audit reason (+ "Other" text) for Cash Audit only, slip date not in the future, ₹40,000 counter-slip rule — a failing value is refused with `400 EOD_VALIDATION` + `details`; the record never goes back to exception review). Effect: `version` +1, `versions[]` gets a snapshot (the first correction also stores the approved original as v1), one `corrections[] {version, at, by, byName, field, label, oldValue, newValue, reason}` row per changed field (also mirrored in `modifications[]`), timeline line, the ledger entry (`historyRef.entryId`) amount + text follow a corrected `cashAmountPaise`, workflow event `Approve` (Current_Status `Locked (corrected vN)`) and audit `EOD controlled correction` (before / after snapshot). No approval step (same as CBR / Cash Loading `correct`); maker-checker: whoever created / submitted the request cannot correct it (`MAKER_CHECKER`). Errors: `NOT_LOCKED` (409), `NO_CHANGE`, `REASON_REQUIRED`. `GET /eod/meta` lists `correctable[] {key, label, money}`.

Request body: `{type, atmId, eodDate, category?, auditReason?, auditReasonOther?, slipFileId, slipNo, slipDate, slipAmountPaise, declaredCashPaise, ack:{lang, accepted:true}}`. Event: `{date, boltOpenedAt HH:mm, boltClosedAt?, authorizedBy, countedBy, expectedCashPaise, actualCashPaise, fileIds[≥1], remarks?}`. Ack: `{amountPaise, remarks?, ack}`.

Franchise (`/my/eod`): `GET /records[/:id]`, `POST /records`, `POST /records/:id/{resubmit|events|acknowledge}`, `GET /otc/:token` (view), `POST /otc/:token {name, designation, mobile(10 digits), purpose}` (generate once), `POST /ncr-mark`, `GET /history`, `GET /monthly?month`, `GET /monthly/:site/:month`.

**Monthly EOD** (ops module `Monthly EOD`; id `MEOD-<yyyy-mm>-<siteId>`): source by funding model — FFM: daily CBR + CBR master records; SF: Cash Loading master records (never mixed). The EOD side is the CRM EOD cash acknowledgements in the history ledger; a day mismatches when loaded/dispensed/closing differ and the difference is not accepted. Current month = `Month open`.
`GET /eod/monthly?month&frId&atmId` · `GET /eod/monthly/:site/:month` · `POST …/review {text}` (Verify/Reconcile) · `POST …/reconcile {text}` (Finance Reconcile) · `POST …/correct {date, field: opening|loaded|dispensed|closing, valuePaise, reason}` · `POST …/accept {date, reason}` · `POST …/verify` (Verify; no open mismatch; corrector can't verify) · `POST …/approve` (Approve; verifier can't approve). Verified months are locked for corrections.

## 5. Forecasting — `/forecast`, `/my/forecast`

Ops module `Forecasting`: create/edit/submit = `Analyze` (Finance) or Admin `Control`; approve/reject/reverse = `Approve` (Admin); view = `View`; franchise = `View Own`.

Cash forecast (BM / FFM; site type must match): `GET /forecast/cash?kind&date&bank&state&city&atmId&status&frId` (+ `kpi`: siteCount, morning, dispensed, today's indent, required indent) · `GET /forecast/cash/suggest?kind&atmId&date&morningBalancePaise` (PROVISIONAL rule: 7-day avg dispense × 2 − morning balance, rounded up to ₹10,000) · `POST /forecast/cash {kind, date, atmId, craFeasibility, morningBalancePaise, dispensedPaise, todaysIndentPaise, requiredIndentPaise > 0, reason (required when required ≠ today's)}` (one per kind + date + ATM) · `PATCH /forecast/cash/:id` (Draft/Rejected → Draft) · `POST /forecast/cash/{submit|approve|reject} {ids}` → `{updated, skipped[{reason}]}` (maker-checker on approve/reject).

ALF forecast: `GET /forecast/alf?status&atmId&from&to` · `POST /forecast/alf {atmId, type: Weekly(≤7 d)|Monthly(≤31 d), start, reversal > start, amountPaise, purpose}` (no overlapping live period per ATM, `409 ALF_OVERLAP`) · `PATCH /forecast/alf/:id` · `DELETE /forecast/alf/:id` (Draft/Rejected) · `POST /forecast/alf/{submit|approve|reject|reverse} {ids}`.

Franchise: `GET /my/forecast/cash`, `GET /my/forecast/alf` (own franchise).

## Approver independence

The final approval of a CBR / Cash Loading record and of an ALF disbursement must come from a user who neither created, submitted nor **verified** it — for every role, Super Admin included (`MAKER_CHECKER`).

## Phase 4b additions

* `GET /cbr/daily/counters?latest=true` (also `/my/cbr/daily/counters`) → the latest counter clear per ATM (one row each); without `latest` the 200 most recent clears.
* Seed `seedMonthlyEodOct` (additive, idempotent): daily denomination CBR for every day of **2026-10** for three CRM full-funding sites plus the matching CRM Routine EOD acknowledgements (one ₹500 difference per site → a mismatch day on the Monthly EOD screen).

## Seed (`seed()` in the phase file)

Deterministic from the seeded sites (demo franchise `FR-UP-00305`'s sites first): 12 CBR + 12 Cash Loading records across every status, 20 days of daily denomination CBR for 5 FFM sites + counter clears, 10 ALF requests (all statuses), 12 CRM EODs (every stage) + history incl. NCR/Perto marks, BM/FFM cash forecasts and ALF forecasts. Counters are bumped so new ids continue after seeded ones.
