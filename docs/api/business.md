# Business modules — API (Phase 3)

Base URL `/api/v1`. Conventions, error shape and guard names are the same as in [`../API.md`](../API.md):
`right(Module, Action)` = module rule AND global action right; `action(X)` = global right only; `staff` = Franchisee refused
(`FRANCHISEE_SELF_SERVICE_ONLY`); `franchisee` = Franchisee only, filtered to the user's own franchise (`FRANCHISEE_ONLY` otherwise).
Money is always **integer paise** (`…Paise` fields). Every site reference is validated against the Site Master
(`SITE_NOT_FOUND`, `SITE_ATM_MISMATCH`). Mutations are audited (entity diff) and emit workflow events
(`Legal`, `Projects`, `Site Installation`, `Onboarding`, `HRMS`, `Work Management`) — task + email + notification.
Maker-checker (`MAKER_CHECKER`, 403): the creator / uploader / submitter of a record never verifies or approves it.

Code: `src/modules/{legal,projects,onboarding,hrms,tasks,broadcast,mail,reports,privacy}`, mounted by
`src/modules/phases/business.ts`; demo data in `src/modules/projects/businessSeed.ts`; providers
`src/providers/{kyc,esign,push}.ts`.

## Legal (`/legal`, staff) — rights `right(Legal, …)`

Per-site sequence **LOI → AFF (Affidavit) → AGR (Agreement) → KYC → PVC** (`BNK` bank mandate optional, outside the sequence).
A document can be submitted only when the previous one is `Approved` (`409 LEGAL_SEQUENCE`). Status flow:
`Action Required → Under Review → Approved | Resubmission Required → (re-upload) Under Review`. Approval **locks** the document
(`409 LOCKED` on upload); the controlled correction is a **revision** (new version, old one superseded with reason).
Every state change is mirrored into the Site Master legal tracker (`sites.legal.<LOI|Affidavit|Agreement|KYC|PVC>`) and completes
the site's `legal` step when all five are final. Immutable trail in `legal_events`.

| Method | Path | Right | Notes |
|---|---|---|---|
| GET | `/legal/overview` | View | counts by status/kind, overdue, sites cleared, register KPIs |
| GET | `/legal/docs` | View | `?siteId&frId&kind&status&overdue=true&q` paginated |
| GET | `/legal/docs/export.csv` | Export | |
| GET | `/legal/docs/:docId` | View | + `meta`, `events` |
| POST | `/legal/docs` | Create | issue an original for signature `{siteId\|atmId, kind, instructions, dueDate, fileId?, fileName?}` → Action Required; franchise users notified (push) |
| POST | `/legal/docs/upload` | Create | workspace upload of the signed copy `{siteId\|atmId, kind, fileName, fileSizeKb, fileId?, siteLoi?, remarks?, linkStatus?}` → Under Review (creates the doc on first upload) |
| POST | `/legal/docs/:docId/review` | Approve | `{decision: Approved\|Rejected, reason}` — reason required to reject; uploader cannot review |
| POST | `/legal/docs/:docId/revision` | Edit | `{instructions, dueDate, reason, fileId?}` → v(n+1), Action Required, unlocks |
| POST | `/legal/docs/:docId/reminder` | Edit | in-app + push to the franchise users |
| POST | `/legal/docs/:docId/access` | View | `{kind: Viewed\|Downloaded, source}` access log |
| POST | `/legal/docs/:docId/couriers` | Edit | originals courier `{direction, courier, awb, dispatchedAt?, remark?}` |
| PATCH | `/legal/docs/:docId/couriers/:courierId` | Edit | `{status: Dispatched\|In Transit\|Delivered\|Returned, deliveredAt?, receivedBy?}` |
| POST | `/legal/docs/:docId/esign` | Edit | agreements only — request via e-sign provider |
| POST | `/legal/docs/:docId/esign/refresh` | View | poll provider status |
| GET | `/legal/sites/:siteId\|atmId` | View | legal site record: site (incl. `contact {phone, email}` of the franchise), docs in sequence, readiness, cheques, PVC, other docs |
| GET | `/legal/audit` | View | `?ref&siteId&event` legal trail |
| GET/POST | `/legal/cheques` | View/Create | cheque collection register (FM checks): entries `{sn, bankName, accountNumber, chequeNumber(6), allottedTo}` |
| GET/PATCH/DELETE | `/legal/cheques/:id` | View/Edit/Edit or Delete | delete is soft: `{reason}` mandatory, `deletedAt/By/deleteReason` kept, audited (Legal Team has Edit but no global Delete) |
| GET | `/legal/cheques/export.csv` | Export | |
| GET/POST, GET/PATCH/DELETE | `/legal/pvc`, `/legal/pvc/:id` | View/Create/Edit/Edit or Delete | `?expiringBefore=YYYY-MM-DD`; delete is soft with `{reason}` |
| GET/POST, GET/PATCH/DELETE | `/legal/other-docs`, `/legal/other-docs/:id` | View/Create/Edit/Edit or Delete | verified documents are locked; delete is soft with `{reason}` |
| GET | `/my/legal/cheques[/:id]`, `/my/legal/pvc[/:id]`, `/my/legal/other-docs[/:id]` | Franchisee | own franchise's records only (deleted ones hidden), `?siteId` |
| POST | `/legal/other-docs/:id/verify` | Approve | `{decision: Verified\|Action Required, remark}` (maker-checker) |

Franchisee self-service (`/my/legal`, franchisee): `GET /docs` (own franchise), `POST /docs/:docId/upload {name, sizeKb, fileId?}` (mobile app signed copy → Under Review; refused while under review / approved), `POST /docs/:docId/viewed`.

## Projects (`/projects`, staff)

Project overlay per Site Master site (LOI number — unique, case-insensitive —, site name/category, owner, executive, dates, closure).
Lifecycle (`Pipeline | Active | Incomplete | Completed | Closed | Archived`) and pending categories are derived live from the
site steps / legal tracker / account mapping / installation.

| Method | Path | Guard | Notes |
|---|---|---|---|
| GET | `/projects` | action(View) | `?frId&state&lifecycle&pending&executive&q&sort` → rows (incl. `createdAt`, `createdBy`) + `lifecycleCounts` |
| GET | `/projects/summary` | action(View) | lifecycle + pending counts, installations running / pending approval |
| GET | `/projects/export.csv` | action(Export) | |
| GET | `/projects/:siteId` | action(View) | row + ownership history + events + installations |
| PATCH | `/projects/:siteId` | CRM roles + Edit | `{loiNumber?, siteName?, siteCategory?, startDate?, targetDate?}` — `409 LOI_TAKEN` |
| POST | `/projects/:siteId/ownership` | CRM roles + Assign | `{field: Project Executive\|Site Owner, to, reason}` (old + new kept) |
| POST | `/projects/:siteId/close` / `/restore` | SA / Admin / Project Head | `{status: Closed\|Archived, reason}` / `{reason}` |

CRM roles = Super Admin, Admin, Project Head, Project Team, Operations Team.

## Site Installation (`/installations`, staff)

Six stages (Site Info, Initial Readiness, Equipment, Operational Activation, Documentation & Account, Final). Statuses
`In Progress → Submitted by Franchise → (Correction Requested) → Pending Admin Approval → Approved | Rejected by Admin → Reopened`.
Submission runs the final checklist validation (`400 VALIDATION_FAILED`, `details.issues`). Admin approval: **locks**, stores
an approved **version snapshot**, and **syncs the Site Master** (installation Completed, siteSetup / assetsDelivery / firstTxn steps,
operational when Cash Live). Reopen (Admin, reason) keeps the version history. Photos are never hard-deleted (soft delete / replace).

| Method | Path | Guard | Notes |
|---|---|---|---|
| GET | `/installations` | action(View) | `?siteId&frId&status&approval&executive&q` (+ completion / current stage) |
| GET / PUT | `/installations/checklists` | View / right(Setup, Edit) | configurable readiness / equipment checklists (versioned) |
| GET | `/installations/export.csv` | action(Export) | |
| GET | `/installations/:id` | action(View) | record + stages, completion, validation, checklists |
| POST | `/installations` | CRM + Create | `{site (Site ID or ATM ID), executive, crmExecutive, targetDate}` → 201, or 200 `{existed:true}` for a running record |
| PATCH | `/installations/:id/entries/:stage/:key` | CRM + Edit | stage `readiness\|equipment\|documentation`, `{status, value?}` (status validated against the checklist) |
| PATCH | `/installations/:id/activation` | CRM + Edit | `{techLive, techLiveDate, cashLive, cashLiveDate, projectionDate, remarks}` |
| PUT | `/installations/:id/final-remarks` | CRM + Edit | team-only (never shown to the franchise) |
| POST | `/installations/:id/photos` | CRM + Edit | `{stage, itemKey, name, fileId?, source, gps?, replacesId?}` (CRM uploads are accepted) |
| POST | `/installations/:id/photos/:photoId/review` | CRM + Edit | `{decision: Accepted\|Rejected, reason}` — rejection → Correction Requested + franchise push |
| DELETE | `/installations/:id/photos/:photoId` | CRM + Edit | soft delete `{reason}` |
| POST | `/installations/:id/entries/:stage/:key/review` | CRM + Edit | stage also `activation`; `{decision: Verified\|Correction Requested, remark}` |
| POST | `/installations/:id/request-correction` | CRM + Edit | `{remark}` |
| POST | `/installations/:id/submit` | CRM + Edit | to Admin |
| POST | `/installations/:id/decision` | SA / Admin | `{decision, remarks}` (maker-checker vs submitter) |
| POST | `/installations/:id/reopen` | SA / Admin | `{reason}` |
| POST | `/installations/:id/reassign` | CRM + Assign | `{field: executive\|crmExecutive, to, reason}` |

Franchise app (`/my/installations`, franchisee): `GET /`, `GET /:id`, `PATCH /:id/entries/:stage/:key {status, value?, franchiseRemark?}`,
`PATCH /:id/activation`, `POST /:id/photos` (GPS Camera / Gallery → Pending Review), `POST /:id/submit {remark?}` (blocked while rejected photos are not replaced).

## Onboarding (`/onboarding`, staff) — `right(Onboarding, …)`

Applications `Draft → Under review → KYC pending (opens a KYC case) → Approved | Rejected`; approval requires the KYC case `Approved`
(`409 KYC_NOT_APPROVED`). Aadhaar numbers anywhere in free-form input are reduced to `XXXX-XXXX-1234`; bank account numbers are masked in responses.

| Method | Path | Right | Notes |
|---|---|---|---|
| GET | `/onboarding/applications` | View | `?status&type&state&q` + `counts` |
| GET | `/onboarding/applications/export.csv` | Export | |
| GET | `/onboarding/applications/:id` | View | |
| POST / PUT | `/onboarding/applications[/:id]` | Create / Edit | `{form, applicantName?, applicantEmail?, type?, submit?, source?}` — submit checks mandatory fields (`INCOMPLETE_APPLICATION`). PUT **merges** `form` into the stored one and ignores masked values echoed back (`XXXX…1234`, `••••1234`, `****1234`), so the stored account number is kept |
| DELETE | `/onboarding/applications/:id` | Edit or Delete | soft delete of a **Draft** only (`NOT_DRAFT`), `{reason}` |
| POST | `/onboarding/applications/:id/status` | Edit | `{status: Under review\|KYC pending, note?}` |
| POST | `/onboarding/applications/:id/decision` | Approve | `{decision: Approved\|Rejected, reason}` (creator cannot decide) |
| GET | `/onboarding/kyc`, `/onboarding/kyc/:id` | View | KYC cases |
| POST | `/onboarding/kyc` | Create | open a case for a franchise `{franchiseId, fields:{pan, entityType, nameOnPan, dob, aadhaarLast4 (4 digits only), address}}` → franchise KYC `In review` |
| POST | `/onboarding/kyc/:id/documents` | Edit | new version `{type: PAN Card\|Aadhaar\|Rent Agreement, name, fileId?}` |
| PATCH | `/onboarding/kyc/:id` | Edit or Approve | `{note?, checklist?, checkedDocs?}` |
| POST | `/onboarding/kyc/:id/verify` | Edit or Approve | PAN check via the KYC provider (name-match stored) |
| POST | `/onboarding/kyc/:id/decision` | Approve | `{approve, reason}` — needs all documents + checklist; franchise KYC → Verified / Pending |
| GET / POST | `/onboarding/employees` | View / Create | employee onboarding (codes `DITMP…` / `TP…` generated) |
| GET / PATCH | `/onboarding/employees/:id` | View / Edit | id = onboardingId, employee code or TP code. PATCH merges `profile` and ignores masked account numbers |
| DELETE | `/onboarding/employees/:id` | Edit or Delete | soft delete while not activated (status Pending, no employee id; else `NOT_DRAFT`), `{reason}` |
| POST | `/onboarding/employees/:id/status` | Approve | `{status, reason?}` — activation creates the hierarchy employee (`/employees`) once |

## Onboarding → network provisioning

Approving an application (`POST /onboarding/applications/:id/decision {decision: Approved}`) also creates the franchise through the franchises service (tier from the application type: Franchise / Master / Super Master; parent = form `masterFranchiseId` when it is a usable MF / SMF of a fitting tier, else Company; status **Pending Approval**, so the network approval right still applies) and, for a Franchise-tier application with site details (`siteNumber` + `existingAtmId` + `pinCode`), a site stub through the sites service. Invalid / taken site details are skipped with a reason (`network.skipped[]`) and never block the approval. Result in `application.network {frId, siteIds, skipped, at, by}`, audited (`Network records created from approved application`). Idempotent: `POST /onboarding/applications/:id/provision` (right(Onboarding, Approve)) re-runs it for an approved application and never creates a second franchise.

## HRMS (`/hrms`, staff) — `right(HRMS, …)`

**Leave** — types `Casual Leave` (12/FY), `Sick Leave` (12), `Earned Leave` (15), `Leave Without Pay` (unlimited); FY = April–March; days exclude Sundays; `halfDay` = 0.5 (single date).
`GET /hrms/leaves` (own unless HRMS Approve; `status`, `type`, `fy`, `employeeId`, `mine`) · `GET /hrms/leaves/balance?employeeId&fy` (entitled / used / pending / available per type; others' balance needs HRMS Approve or Edit) · `GET /hrms/leaves/:leaveId` · `POST /hrms/leaves {type, from, to, halfDay?, reason}` (HRMS Create; own employee record; `INVALID_RANGE`, `LEAVE_OVERLAP`, `INSUFFICIENT_BALANCE`; workflow Submit) · `POST /hrms/leaves/:id/decision {decision, remark?}` (HRMS Approve; never own — `MAKER_CHECKER`; reject needs a remark; approval marks the dates On Leave / Half Day in attendance, refused when the employee punched in that day) · `POST /hrms/leaves/:id/cancel {reason}` (applicant only; pending, or approved and not yet started — the attendance rows it created are removed).

**Attendance regularisation** — `GET /hrms/attendance/regularisations` · `POST /hrms/attendance/regularisations {date (past), punchIn, punchOut, requestedStatus?, reason}` — `punchIn` / `punchOut` as ISO with any offset (`2026-10-28T09:30:00+05:30`, `…Z`) **or** IST wall-clock `YYYY-MM-DDTHH:mm[:ss]` (interpreted as Asia/Kolkata); normalised to UTC. Out must be after in and both must fall on the regularised IST day (`400 INVALID_RANGE`); unparseable → `400 VALIDATION_ERROR`. (one pending per day; not on a leave day) · `POST …/:regId/decision {decision, remark?}` (HRMS Approve, not own; approval writes punch in / out, work minutes and status into the attendance row with history "Regularised") · `POST …/:regId/cancel` (requester, pending only).


| Method | Path | Right | Notes |
|---|---|---|---|
| GET | `/hrms/attendance` | View | `?date&from&to&department&status&employeeId&mine` + `stats`; roles without HRMS Edit see only their own rows |
| GET | `/hrms/attendance/export.csv` | Export | |
| POST | `/hrms/attendance/punch-in` / `punch-out` | Create | self (user's employee record); Late after 09:45 IST; once per day |
| POST | `/hrms/attendance/mark` | Edit | HR marks / corrects `{employeeId, date, status, punchIn?, punchOut?, remark}` (history kept) |
| GET | `/hrms/expenses` | View | `?status&stage&segment&source&month&mine` — non-approvers see only their own claims |
| GET | `/hrms/expenses/summary` | View | by expense head, paise; filters as the list plus `from`, `to` (claim date, YYYY-MM-DD) and `department`; echoes `filters` |
| GET | `/hrms/expenses/export.csv` | Export | |
| GET | `/hrms/expenses/:claimNo` | View | |
| POST | `/hrms/expenses` | Create | `{segment: Office\|Field\|Other, items:[{date, category, purpose, amountPaise (int), paymentMode, receiptName, receiptFileId?, route?, km?}], submit}` |
| PATCH | `/hrms/expenses/:claimNo` | Create | claimant edits Draft / Rejected `{items?, submit?}` |
| POST | `/hrms/expenses/:claimNo/decision` | Approve | stage-wise **Senior → HR → Admin → Finance**; claimant cannot approve, one person cannot sign two stages, Admin stage = SA/Admin, Finance stage = Finance/SA/Admin |

**Contract** `src/modules/hrms/api.ts` → `addHrmsExpense({source, refId, amountPaise, description, department?, claimant?})`:
creates one pending claim (stage Senior) + HRMS Submit workflow; idempotent per `(source, refId)` (returns the existing claim no.);
joins the caller's transaction; returns `null` (never throws) for a non-integer / non-positive amount or empty refId.

## Work Management (`/tasks`, staff) — `right(Tasks, …)`

`New → Assigned → In Progress → (Waiting/Blocked) → Pending Approval → Closed`; SLA never pauses (`sla` on every task).
Ad-hoc tasks with an approver need approval before close; the assignee cannot approve / return their own submission.
Dependencies (`blockedBy`) block start/close and are cleared automatically when the blocker closes.

| Method | Path | Right | Notes |
|---|---|---|---|
| GET | `/tasks` | View | `?view=all\|mine\|approvals\|created&status&priority&department&region&kind&entityId&parentId&overdue&open` |
| GET | `/tasks/command-center` | View | `?period=today\|week\|month&departments&regions` KPIs, dept × region cells, blockers |
| GET | `/tasks/export.csv` | Export | |
| GET | `/tasks/:id` | View | + subtasks, blockers, blocks |
| POST | `/tasks` | Create | `{title, priority, department, dueAt, assigneeId?, approverId?, reviewerId?, parentId?, entityId?, blockedBy?, kind?}` (default approver = workflow approver) |
| POST | `/tasks/:id/reassign` | Assign | `{assigneeId?, reason}` (SLA kept) |
| POST | `/tasks/:id/{assign,start,block,resume,submit,approve,return}` | Assign / Edit | `{note}` (block / return need a note) |
| POST | `/tasks/:id/close` | Close | auto-unblocks dependents → `{task, unblocked}` |
| POST | `/tasks/:id/evidence`, `/evidence/:evId/verify`, `/comments` | Edit / View | comments notify `@Employee Name` mentions |

## Broadcast (`/broadcasts`, staff) — `right(Broadcast, …)`

`Draft | Pending Approval → Approved → Scheduled | Published`, `Changes Requested`, `Rejected`. Approval stores status
`Approved` with `approvedBy / approvedByUserId / approvedAt` first; in the same action an instant broadcast moves on to `Published` and a future
scheduled one to `Scheduled` — `history[]` shows each step (`Approved` then `Published` / `Scheduled`) and the audit `after` carries
`approvedStatus: Approved`. `publishDue()` also publishes any broadcast still at `Approved` that is due (or has no schedule). List `counts`
include `Approved`. Audience
`{allStaff, allFranchisees, roles[], departments[], franchiseIds[], states[]}` is resolved to active users; publishing writes one
delivery row per recipient, in-app notifications, **push via the push provider** (topics `user:<userId>`) and email for the Email channel.

| Method | Path | Right | Notes |
|---|---|---|---|
| GET | `/broadcasts` | View | + status counts — items carry `readCount`, `ackCount`, `readPct`, `ackPct` |
| GET | `/broadcasts/approval-queue` | Approve | |
| GET | `/broadcasts/inbox` | auth (staff) | own deliveries |
| GET | `/broadcasts/reports` | View | read / ack % per published broadcast |
| GET | `/broadcasts/export.csv` | View | |
| POST | `/broadcasts/run-scheduler` | SA / Admin | publish due scheduled broadcasts (`publishDue()` for a job) |
| GET / POST | `/broadcasts/push` | View / Create | push campaigns `{campaignName, title, description, organizationUnits, departments, designations, audience, fromDate, toDate, priority}` (sent immediately when active) |
| POST / DELETE | `/broadcasts/push/:id/toggle`, `/broadcasts/push/:id` | Edit | |
| GET | `/broadcasts/:id`, `/broadcasts/:id/recipients` | View | stats; `?acknowledged=` |
| POST / PATCH | `/broadcasts`, `/broadcasts/:id` | Create / Edit | author edits Draft / Changes Requested / Rejected |
| POST | `/broadcasts/:id/decision` | Approve | `{decision: Approve\|Reject\|Request Changes, remarks}` (author cannot decide) |
| POST | `/broadcasts/:id/read`, `/ack` | auth | `409 ALREADY_ACKNOWLEDGED` |

Franchisee: `GET /my/broadcasts`, `POST /my/broadcasts/:id/read`, `POST /my/broadcasts/:id/ack`.

## Mail (`/mail`, staff) — `right(Email, …)`

Internal mailbox: each user only sees their own mailbox copies. Sending creates the sender's `sent` copy and an `inbox` copy per
internal recipient (BCC hidden); external addresses go out through the email provider. Replies (`replyTo`) stay in the thread;
`link {module, refId}` makes it a case email.

`GET /mail?folder=inbox|sent|drafts|archived|starred|scheduled&status&priority&unread&refId&q` (+ `unread`),
`GET /mail/threads/:threadId`, `GET /mail/cases/:refId` (case timeline = linked mails + workflow system emails for the record),
`GET /mail/:id` (marks read), `POST /mail/drafts`, `PATCH /mail/drafts/:id`, `DELETE /mail/drafts/:id`,
`POST /mail/send {draftId? | to, cc, bcc, subject, body, priority, attachments, replyTo, link, scheduledAt?}`,
`POST /mail/run-scheduler` (SA/Admin), `PATCH /mail/:id {read, starred, archived, status, priority}`, `DELETE /mail/:id` (trash).

## Reports (`/reports`, staff) — `right(Reports, …)`; dashboard (`/dashboard`, auth)

| Method | Path | Guard | Notes |
|---|---|---|---|
| GET | `/reports` | View | catalog: 6 categories, 40+ reports (`kind: live \| sheet \| external`) |
| GET | `/reports/:id` | View | `?from&to&q&limit` → `{report, available, columns, rows, total}`; *external* reports read another module's collection when it exists (`available:false` otherwise) |
| GET | `/reports/:id/export.csv` | Export | money columns in rupees; export is audited (`export-activity` report) |
| GET | `/reports/sheets/:sheet` | View | financial sheets `bs, axis-icd, clf, sd, ffm-eod, overage-deposit, dlr2, dlr3` (list) |
| GET | `/reports/sheets/:sheet/:rowId` | View | record + change history |
| POST | `/reports/sheets/:sheet` | Reports Create or Finance Edit | `{data}` (atmId validated against the Site Master) |
| PATCH | `/reports/sheets/:sheet/:rowId` | Reports Create or Finance Edit | `{data, version?}` — versioned; `409 VERSION_CONFLICT` |
| DELETE | `/reports/sheets/:sheet/:rowId` | Reports Create or Finance Edit | soft delete, `{reason}` (hidden from lists / exports; audited) |
| DELETE | `/reports/schedules/:id` | Reports Delete or Export | soft delete, `{reason}` (deactivated, hidden, audited) |
| POST | `/reports/sheets/:sheet/import` | Reports Create or Finance Edit/Import | `{rows, mode: append\|replace}` — all-or-nothing (`IMPORT_INVALID`) |
| GET | `/reports/sheets/:sheet/export.csv` | Export | |
| GET | `/reports/monthly/cbr-mis?month=YYYY-MM` (+ `/export.csv`) | View / Export | CBR records (Operations `cbr_records`) per denomination: notes + amounts in paise |
| GET | `/reports/monthly/txns?month=YYYY-MM` (+ `/export.csv`) | View / Export | `txnForMonth()` contract joined with the Site Master |
| GET / POST / DELETE | `/reports/saved-views[/:id]` | View | own saved views |
| GET / POST / PATCH | `/reports/schedules[/:id]` | View / Export | scheduled exports; `POST /reports/schedules/:id/run` emails the CSV now |
| GET | `/dashboard/summary` | auth | staff: KPIs, pending approvals by module, ticket counts, finance totals (paise), recent activity; franchisee: own franchise summary |
| GET | `/dashboard/notices` | auth | user's notifications in the frontend Notice shape `?unread&limit` |

## Privacy — DPDP (`/privacy`, staff; officers = Super Admin / Admin / Legal Team)

| Method | Path | Guard | Notes |
|---|---|---|---|
| GET | `/privacy/dashboard` | officer | consents, grievances (open / overdue), rights, breach timers, deletion queue, vendors |
| GET / PATCH | `/privacy/settings` | action(View) / SA, Admin | DPO, grievance SLA days per priority, rights SLA, breach report hours (≤ 72), alert recipients |
| GET / POST | `/privacy/consents` | officer | record consent (`Given` event) |
| GET | `/privacy/consents/events` | officer | |
| POST | `/privacy/consents/:id/withdraw` | officer | only consent-based processing (`NOT_CONSENT_BASED`) |
| GET / POST | `/privacy/notices` | View / officer | privacy notice versions (publish supersedes) |
| GET | `/privacy/grievances[/:id]` | officer | `?status&priority&category&overdue&draft` |
| POST | `/privacy/grievances` | action(Create) | any staff registers (acknowledgement email) |
| PATCH | `/privacy/grievances/:id` | officer | status flow, reassignment, priority (re-computes SLA), identity verification, communications; close requires verified identity + closure details |
| POST | `/privacy/grievances/:id/submit`, `/privacy/grievances/escalate-overdue` | officer | escalation to the configured authority |
| GET | `/privacy/breaches[/:id]` | officer | each with `timer {deadline, msLeft, hoursLeft, state: Report pending\|Report overdue\|Detailed report sent, extended}` |
| POST | `/privacy/breaches` | action(Create) | registers + **immediate alert** (email + push to the alert recipients); 72-hour detailed-report timer from detection |
| POST | `/privacy/breaches/:id/actions` | officer | `{kind}`: `submit, resend-alert, status, block, evidence, investigation, affected, notify-users, board-initial, board-detailed (after initial), board-extension, corrective-add, corrective-toggle, close` (close needs root cause + detailed report + all corrective actions done) |
| GET / POST / PATCH | `/privacy/rights[/:id]` | officer | data-principal requests; completing an Erasure queues a deletion item |
| GET / PUT | `/privacy/retention[/:id]` | officer | retention policies |
| GET / POST | `/privacy/deletion`, `/privacy/deletion/:id/{approve,delete,hold,release}` | officer | requester cannot approve; delete issues a certificate |
| GET / PUT | `/privacy/vendors[/:id]` | officer | processors / DPA status |

**My Privacy** (every signed-in user — staff at `/privacy/my`, franchisees also at `/my/privacy`): `GET /` (own consents, rights
requests, grievances, DPO contact), `POST /consents/:id/withdraw`, `POST /rights {type, details, nominee?}` (registered account ⇒
identity verified ⇒ In Progress), `POST /grievances`, `POST /grievances/:id/submit`.

## Providers

- `providers/kyc.ts` — `KycProvider { verifyPan, verifyBank }`; `DevKycProvider` (format checks + deterministic name-match; local only). `kycProvider()` / `setKycProvider()`.
- `providers/esign.ts` — `ESignProvider { request, status }`; `DevESignProvider` (Requested → Signed on first poll). `esignProvider()` / `setESignProvider()`.
- `providers/push.ts` — FCM-shaped `PushProvider { send({to: tokens|topics, title, body, data, priority}) }`; `ConsolePushProvider` (logs, keeps `outbox`). `pushProvider()` / `setPushProvider()`.

## Seed (`seed()` in `phases/business.ts`)

Deterministic, from the seeded sites / franchises / employees / users (clock fixed at 20 Nov 2026), each block only when its
collection is empty: legal sequence docs for 30 sites (consistent with the site legal tracker; the franchisee persona's sites first),
10 cheques, 10 PVC, 8 other docs, project overlays for every site, 13 installations (all statuses, one for FR-UP-00305), 16
applications + KYC cases, 6 employee onboardings, ~5 working days of attendance, 17 expense claims (incl. one Courier claim),
10 work tasks, 5 broadcasts + deliveries, 3 push campaigns, mail threads, 96 financial-sheet rows, saved views / schedules,
and the DPDP registers (settings, notices, consents + events, grievances, 2 breaches, rights, retention, deletion queue, vendors).
