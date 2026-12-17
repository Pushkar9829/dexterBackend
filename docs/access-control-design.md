# Access control (RBAC phases 1-5) — design

Branch `super-admin-rbac`. Goal: **one Super Admin decides every role and permission**, module-, role- and
action-wise, with day-one parity: on the first boot the new model answers every question exactly like today's checks.

Code: `src/modules/access/` — `catalog.ts`, `model.ts`, `legacy.ts`, `engine.ts`, `store.ts`, `superAdmin.ts`,
`routes.ts` (mounted at `/access`). Tests: `tests/access-super-admin.test.ts`, `tests/access-engine.test.ts`.
UI: v2 `Identity & Access › Access control` (`/governance/access`, `v2/src/modules/admin/AccessControl.tsx`).

## 1. Phase 1 — the single protected Super Admin

* Exactly one active Super Admin. The seeded account (`USR-001`, admin@dexterindia.com) is kept; if it is missing the
  oldest Super Admin is kept.
* Refused for the Super Admin (`SUPER_ADMIN_PROTECTED`): delete / disable / block, demotion (role change), employee
  exit of the linked employee, device reject / deactivate, removing its rights (its grant row is immutable — the engine
  always answers *yes* for it), editing its own access. Failed logins are still counted and audited, the account is
  **never locked** (a `securityEvent` is logged instead; CAPTCHA still applies).
* Creating or promoting another user to Super Admin is always refused (`SUPER_ADMIN_UNIQUE`). The only way is the
  **transfer**: `POST /access/super-admin/transfer {toUserId}` → OTP (purpose `transfer`, 15 min) to the current
  Super Admin → `POST /access/super-admin/transfer/confirm {transferId, code}`. Old Super Admin → Admin, new → Super
  Admin, both sessions revoked, audited (`Super Admin transferred`) and versioned. `…/transfer/cancel` cancels.
  Franchisees and inactive users cannot receive it.
* Boot check (`enforceSingleSuperAdminOnStartup`, also at the end of the seed): when more than one Super Admin
  exists, the keeper is chosen as above and the others are **flagged** `superAdminConflict` (not demoted), audited and
  raised as a `Privilege conflict` security alert. A flagged account keeps its role but cannot manage permissions
  (`SUPER_ADMIN_CONFLICT`) until the Super Admin resolves it: `POST /access/super-admin/conflicts/:userId/resolve {role}`.
* **Permission management** (all `/rbac` writes, all `/ops-permissions` writes, functional-role assignment
  `PUT /projects/installations/rules/roles/:employeeId`, login-role changes of users, every `/access` write) needs the
  Super Admin or a user granted `identity.manage-permissions · Control` (“Access Control › Manage permissions”).
  Admin keeps **read** access to the permission screens but can no longer change them (intentional change; the
  existing tests that used Admin for permission edits now use the Super Admin).
* Managers (non-SA holders of Manage permissions) cannot: grant/revoke Manage permissions, edit their own access,
  edit the Super Admin, roll back, change the engine flag, transfer the Super Admin.

## 2. Phase 2 — unified catalogue, roles, grants, engine

### 2.1 Catalogue (`catalog.ts`, `GET /access/catalog`)

Sections follow the v2 sidebar; each module has a stable key, its actions, v2 paths, panels and the **legacy source**
used for migration and parity:

| Legacy source kind | Meaning |
|---|---|
| `module` | RBAC module right (`module_rights`) ∩ global action right (`roles`) — today's `canIn` |
| `ops` | Operations matrix cell (`ops_permissions`) — today's `opsAllowed` (mapping, overrides, ceiling) |
| `install` | Installation rule (`INSTALL_RULES`, functional roles) — today's `installCan` |
| `master` | Master-data access level (`roles.masterAccess`) — today's `requireMasterAccess` |
| `roles` | Fixed role lists in route guards (per action: a role list, `staff` or `all`) |
| `global` | Baseline (global) action rights — `identity.baseline-actions` (the legacy ceiling) |
| `none` | New permission with no legacy equivalent — `identity.manage-permissions` |

Actions (25): View, View Own, Create, Edit, Delete, Submit, Upload, Request, Raise, Respond, Verify, Process, Review,
Reconcile, Analyze, Approve, Reject, Assign, Close, Export, Import, Download, Print, Copy, Control. The client's list
plus the verbs that exist in today's checks (kept so parity is exact). Installation `Start` = `Create`, `Reopen` = `Control`.

Size (phase 4): **11 sections, 122 modules, 25 actions** — phase 4 added 22 role-list keys and 1 Master Data key
(see the inventory §5).

#### Catalogue keys

### Communication Hub (`communication`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `comm.dashboard` | Dashboard | View | roles |
| `comm.my-work` | My work | View | roles |
| `comm.notifications` | Notifications | View | roles |
| `comm.email` | Email | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Email |
| `comm.announcements` | Announcements (broadcast) | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Broadcast |
| `comm.push-notifications` | Push notifications | View, Create | roles |
| `comm.email-templates` | Email templates | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Setup |
| `comm.tasks` | Tasks (team tasks, command centre) | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Tasks |
| `comm.workflow-tasks` | Workflow tasks | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Tasks |
| `comm.mobile-demo` | Mobile app (demo) | View | roles |
| `comm.support-desk` | Support desk (tickets of others) | View, Edit, Close | roles |

### Franchise Network (`franchise`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `franchise.master` | Franchise master data | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Franchise |
| `franchise.registrations` | Franchise registrations | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Onboarding |
| `franchise.kyc` | KYC | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Onboarding |
| `franchise.uploads` | Franchise uploads (app photos / KYC review) | View, Verify | roles |
| `franchise.transfers` | Franchise mapping / transfers | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Franchise |
| `franchise.transfer-final-approval` | Transfer final approval | Approve | roles |
| `franchise.exits` | Franchise exits | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Franchise |
| `franchise.network-registrations` | Network registrations | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Franchise |

### Projects (`projects`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `projects.site-master` | Site master | View | master |
| `projects.installation` | Site installation | View, Create, Edit, Upload, Verify, Submit, Assign, Approve, Control | install |
| `projects.site-creation` | Site master creation (onboarding step) | Create | install |
| `projects.apna-app` | Apna App registration | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Franchise |
| `projects.site-closure` | Site Closure & FNF | View, Create, Edit, Approve, Close | roles |
| `projects.atm-audit-trail` | ATM audit trail | View, Download | roles |

### Operations (`operations`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `ops.cbr` | CBR (overview + replenishment) | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: CBR |
| `ops.cash-loading` | Cash loading | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Cash Loading |
| `ops.alf` | ALF register | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: ALF |
| `ops.forecasting` | ALF Forecast / BM cash forecast | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Forecasting |
| `ops.routine-eod` | Routine EOD (overview, CRM EOD) | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Routine EOD |
| `ops.cash-audit-eod` | Cash audit EOD | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Cash Audit EOD |
| `ops.monthly-eod` | Monthly EOD | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Monthly EOD |
| `ops.wla-indent` | WLA Indent | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: WLA Indent |
| `ops.txn-data` | Transaction data | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Transaction Data |
| `ops.wla-statement` | WLA statements | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: WLA Statement |
| `ops.tds-letter` | TDS letters | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: TDS Letter |
| `ops.rp-rolls` | RP rolls | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: MIS & Reports |
| `ops.hamp` | HAMP report | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: MIS & Reports |
| `ops.calling` | Calling Module | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Calling |
| `ops.penalty` | Non-TXN Sites & Penalty | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Penalty |
| `ops.dms` | DMS Database | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: DMS |
| `ops.dms-admin` | DMS Database edits (add / edit / delete / upload / report mail) | Create, Edit, Delete, Import | roles |
| `ops.complaints` | Complaints | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Complaint |
| `ops.complaints-dashboard` | Complaints operations dashboard | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Complaints |
| `ops.field-dispute` | Failed txns dispute | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Field Transaction Dispute |
| `ops.chargeback` | Charge back dispute | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Chargeback Dispute |
| `ops.postal` | Postal & courier | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: Postal / Courier |

### Finance & Accounts (`finance`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `finance.sd` | Security Deposit | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |
| `finance.clf` | Cash Loading Funds (CLF) | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |
| `finance.gst` | GST | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |
| `finance.account-management` | Account Management (settlement bank, payout account) | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |
| `finance.payouts` | Payouts (read) | View | roles |
| `finance.tds-compliance` | TDS compliance | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |
| `finance.hr-payments` | HR Payments | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |
| `finance.overage` | Overage / Shortage Payment | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |
| `finance.icici-sr` | ICICI SR | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |
| `finance.site-expenses` | Site expenses | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Finance |

### Legal & Compliance (`legal`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `legal.documents` | Legal documents | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Legal |
| `legal.fm-checks` | FM checks (cheques) | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Legal |
| `legal.other-documents` | Other legal documents | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Legal |
| `legal.pvc` | Police Verification Report (PVC) | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Legal |
| `legal.my-pvc` | My PVC (own record) | View, Upload | roles |

### MIS & Reports (`mis`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `mis.reports` | Reports | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Reports |
| `mis.ops-mis` | Operations MIS | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: MIS & Reports |
| `mis.ai-overview` | AI overview | View Own, View, Create, Submit, Upload, Request, Raise, Respond, Verify, Assign, Process, Review, Reconcile, Analyze, Approve, Close, Export, Download, Control | ops: AI Overview |

### HR Management (`hr`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `hr.employees` | Employees | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Users |
| `hr.attendance` | Attendance | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: HRMS |
| `hr.leave` | Leave | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: HRMS |
| `hr.expenses` | Expenses | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: HRMS |

### Identity & Access (`identity`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `identity.user-accounts` | User accounts (list / create / edit) | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Users |
| `identity.user-security` | Account security (block, unlock, disable, MFA / password reset) | View, Edit, Control | roles |
| `identity.roles` | Roles & permissions (view) | View, Export | roles |
| `identity.manage-permissions` | Access Control › Manage permissions | Control | none |
| `identity.baseline-actions` | Baseline action rights (legacy ceiling) | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | global |
| `identity.ops-permissions` | Operations permissions (own view) | View | roles |
| `identity.devices` | Devices | View, Approve, Reject, Control | roles |
| `identity.sessions` | Sessions | View, Control | roles |
| `identity.login-history` | Login history | View, Export | roles |
| `identity.alerts` | Security alerts | View, Close | roles |
| `identity.audit` | Audit log | View, Export | roles |

### System Configuration (`system`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `system.master-overview` | Master data overview & database | View | master |
| `system.master-project` | Master data: project part | View | master |
| `system.master-accounts` | Master data: account mapping | View | master |
| `system.master-legal` | Master data: legal tracking | View | master |
| `system.categories` | Categories (dropdown masters) | View | master |
| `system.setup` | Setup | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Setup |
| `system.setup-config` | SLA rules / escalation / org units (edit) | Edit | roles |
| `system.ops-masters` | Operations master data | View, Create, Edit, Delete, Approve, Reject, Assign, Export, Import, Close, Print, Copy, Download | module: Setup |
| `system.company-settings` | Company settings | View, Edit | roles |
| `system.security-policy` | Security policy | View, Edit | roles |
| `system.backup` | Backup & recovery | View, Create | roles |

### Data Privacy (`privacy`)

| Key | Module | Actions | Legacy source |
|---|---|---|---|
| `privacy.compliance` | DPDP compliance | View | roles |
| `privacy.consent` | Consent & notices | View, Edit | roles |
| `privacy.retention` | Data retention & deletion | View, Edit, Approve | roles |
| `privacy.vendors` | Vendors & processors | View, Create, Edit | roles |
| `privacy.grievances` | Privacy grievances | View, Edit, Close | roles |
| `privacy.breaches` | Data breaches | View, Create, Edit | roles |
| `privacy.rights` | Rights requests | View, Edit, Close | roles |
| `privacy.my` | My privacy (own consents / requests) | View, Create | roles |

### 2.2 Data model (`model.ts`) — new collections only

| Collection | Content |
|---|---|
| `access_roles` | `key` (unique), `name`, `description`, `department`, `parentRole`, `level`, `panels` (web / franchiseApp / fieldApp), `dataScope` (Company, Department, Region, Team, Own Franchise) + `legacyDataScope`, `masterAccess`, `kind` (login / ops / project / custom), `system`, `active` |
| `access_grants` | one row per (`roleKey`, catalogue `key`) → `actions[]` |
| `access_users` | per user: extra `roles[]`, `replaceLoginRole[]` (`ops` when an Operations role is mapped), `overrides[]` {id, key, action, effect Grant/Revoke, reason, by, at, expiresAt, legacyId} |
| `access_versions` | `version`, `at`, `by`, `kind` (migration / grants / role / user / rollback / sync), `reason`, `changes[]` (before/after), full `snapshot` {roles, grants, users}, `rolledBackTo` |
| `access_settings` | `_id: 'default'`: `engine` (`legacy` default / `shadow` / `new`), `ceiling` (default true), `migratedAt` |
| `access_sa_transfers` | pending / done / cancelled Super Admin transfers |
| `access_shadow_log` | shadow-mode disagreements (TTL 30 days) |
| `access_chains` | phase 5: approval chain per workflow (`key`, ordered `steps[]`) — see `docs/approval-chains.md` |
| `access_chain_signoffs` | phase 5: sign-offs collected on a multi-sign transition (new engine) |

System roles (`SYSTEM_ROLE_KEYS`): the 12 login roles (same keys as today), `ops:<role>` for the 5 Operations roles
and `project:<role>` for the 3 functional roles. Custom roles: `custom:<slug>`; given to users as **extra roles**
(the login-role enum of `users` is unchanged). Hierarchy (`parentRole`, `level`) is organisational metadata:
permissions are **not** inherited from the parent. Cycles and unknown parents are refused.

### 2.3 Migration (`ensureAccessModel`, boot + seed) — INSERT-ONLY

* Legacy collections (`roles`, `module_rights`, `ops_permissions`, `project_settings`, `users`) are only **read**.
* `access_roles` / `access_grants` are written with `$setOnInsert` upserts: existing rows (possibly edited in the new
  model) are never overwritten. `access_users` docs are inserted only for users whose derived access is non-trivial
  (Operations mapping, functional roles, overrides); everyone else is derived live from legacy until first edited.
* Ops overrides become user overrides on every catalogue key that maps to that Operations module
  (id `<legacyId>:<key>`); `userRoles` become `ops:*` extra roles with `replaceLoginRole: ['ops']` (explicit mapping
  wins over the login role, Franchisee excepted — exactly like `opsAllowed`); functional roles become `project:*`.
* Version 1 (`migration`) snapshots the result. Re-running is idempotent (test: second run inserts nothing, legacy
  dumps byte-identical before/after).
* **Forward sync**: after a legacy write (`/rbac`, `/ops-permissions`, functional roles) the affected rows are
  re-derived into the new model after commit (`kind: 'sync'` version). The new model never writes legacy collections.

### 2.4 Engine (`engine.ts`)

`can(user, key, action)`:
1. Super Admin → yes (a `superAdminConflict` user → no for Manage permissions).
2. Union of the grants of the login role (skipped for `ops` keys when `replaceLoginRole` includes `ops`) and every
   **active** extra role.
3. Overrides in order (expired ones ignored): Grant adds, Revoke removes.
4. Ceiling (when `settings.ceiling`): `ops` keys are capped by the login role's baseline actions via `OPS_TO_GLOBAL`
   (Control exempt); install keys by the `INSTALL_RULES` global right. This is today's behaviour; switch off to let the
   matrix alone decide.

`effectivePermissions(user)` → roles, overrides (expired flagged), `keys` (key → actions) and `pages` (v2 paths with
View / View Own) — used by `GET /access/me` (menu + edit gating) and `GET /access/preview/:userId` ("View as").
State cache 10 s, invalidated on every write.

### 2.5 Flag `ACCESS_ENGINE` (stored in `access_settings`, not `.env`; `PUT /access/settings`, Super Admin only)

* `legacy` (default) — today's checks decide; the new model is maintained but not consulted.
* `shadow` — today's checks decide; the engine is evaluated too and every disagreement is logged
  (logger + `access_shadow_log`; count shown on the Super Admin tab).
* `new` — the engine decides.

Routed through the flag: **every** server-side authorization decision (phase 4, §2.7).

### 2.6 Parity

`tests/access-engine.test.ts` checks, on the seeded database, **every user × every catalogue key × every action**
(> 10,000 decisions) against the real legacy functions (`canIn`, `can`, `opsAllowed`, `installCan`, master access,
role lists): zero mismatches. Also after legacy edits (forward sync) and directly against the legacy helpers.

### 2.7 Phase 4 — backend enforcement (`enforce.ts`)

One helper family decides everything: `requireAccess(key, action)` / `requireAnyAccess(pairs)` (route guards),
`assertAccess` / `allowed` (handlers, services), `moduleRight` / `globalRight` (module rights and baseline rights that
used to call `canIn` / `can` directly). Each computes the legacy answer from the key's catalogue legacy source, then
`decide()` applies the flag. The role lists of the old hard-coded checks are now catalogue keys with a `roles` legacy
source (verbatim), so parity holds by construction and is verified by the parity test. Deny responses keep the old
error codes (and the old wording while the legacy rule decides; in `new` mode the message names the key).

* `requireRole` and `requireSecurityAdmin` are removed. Security / audit routers guard each route with its own key.
* `requireMasterAccess(parts)` maps `parts` to a Master Data key (`system.master-overview` = full only,
  `system.master-project` / `-accounts` / `-legal`, `projects.site-master` = any level, `system.master-funding` =
  project or finance). `req.masterAccess` = the Master Data **level**: legacy `roles.masterAccess`; new engine = the
  highest Master Data key held (`MASTER_LEVEL_KEYS`).
* **Data scope** (rules through the same flag, mismatches logged as `rule:*` in `access_shadow_log`):
  own-franchise scope (legacy: role Franchisee; new: the login role's `dataScope` = Own Franchise — computed once per
  request in `authenticate` → `req.auth.ownFranchiseOnly`, used by `blockFranchisee`, `isFranchisee`, `scopeFilter`,
  self-service endpoints, file access); Master Data level (installation record scope); engineer *assigned-only*
  complaint queue (legacy: role Engineer; new: holds `ops.complaints-assigned` without `ops.complaints` · View).
  Extra roles add permissions, never widen the scope.
* File downloads: every domain is a list of catalogue keys of the owning module; security admins =
  `system.all-documents` · Download.
* Kept hard-coded: the Super Admin rails (phase 1), maker-checker. Workflow stage lists stored as data (finance
  approval chain, PVC policy roles) are approval chains since 2026-12-17 (§2.8, `approval-chains.md` §6).
* Franchise-app writes whose route rule differed from the app's key (`/my/rp-rolls`, `/my/forecast/cash`, franchise
  `POST /txn-data`) use `requireAppAccess(key, action, legacyRule)` (`enforce.ts`): legacy / shadow = today's rule,
  new = the app button's key · action.

### 2.8 Phase 5 — configurable approval chains (`chains.ts`, `chainCatalog.ts`)

Multi-step workflows (maker / checker / approver) are **chains** stored in `access_chains` and edited by the Super
Admin only (`PUT /access/chains/:key`, Access control › Approval chains). A step is bound to a workflow transition and
names the roles (incl. custom roles) that act, an alternative catalogue `key · action`, maker-checker, an optional
amount threshold (extra sign-off above ₹X) and who is notified. Defaults are seeded insert-only and equal today's
rules (no role list, alternatively = today's route guard), verified per chain × step × seeded user by
`tests/access-chains.test.ts`. Same flag: `legacy` → today's guards; `shadow` → today's guards + mismatches logged
as `chain:<key>`; `new` → the chain decides, extra sign-offs answer **202** until the last signer. The workflows' own
maker-checker checks are kept in every mode. Chains are part of the version snapshot (diff `type: 'chain'`, version
kind `chains`) and of rollback. 17 chains wired (CBR, cash loading, routine / cash-audit / monthly EOD, ALF, cash and
ALF forecasts, failed-txn and chargeback disputes, complaints CRM check, penalty, site closure FNF, WLA indent, outward
dak, HRMS expense, payout batch) + 4 role-list chains (Finance approval chain per two-stage register, PVC policy) whose
defaults are the stored lists, read live, not seeded. Inventory, model, engine, what stays legacy and why: **`docs/approval-chains.md`**.

Full list (file:line → old rule → key): `docs/access-enforcement-inventory.md`. Tests: `tests/access-enforcement.test.ts`
(data-scope + file-access parity for every seeded user; legacy vs new on DMS writes, security admin, a custom Penalty
approver, schedulers, payouts, data scope).

### 2.9 Phase 6 — chain-aware UI, 202 sign-offs, chain e-mails

`GET /access/me` returns `chains` (per chain and transition, for the current flag mode); the UI's `canChain` uses it
in `new` mode for the approval buttons of the 17 chains. A 202 sign-off says who signs next; record pages list the
collected sign-offs (`GET /access/chains/:key/signoffs/:refId`); due steps are e-mailed through the workflow mail path
(template `ACCESS_CHAIN_STEP_DUE`, insert-only). Finance approval chain / PVC policy are chains since 2026-12-17
(`approval-chains.md` §6). Deploy / switch-over / rollback: **`docs/rbac-rollout.md`**. Test pass:
**`docs/test-report-rbac.md`**.

## 3. API (`/access`)

| Route | Who |
|---|---|
| `GET /catalog`, `/me`, `/super-admin` | any signed-in user |
| `GET /super-admin/details`, `/roles`, `/grants`, `/users/:userId`, `/preview/:userId`, `/versions`, `/versions/:v`, `/settings`, `/shadow-log` | Super Admin, Admin, holders of `identity.roles · View`, permission managers |
| `PUT /grants {changes, reason}`, `POST /roles`, `POST /roles/:key/copy`, `PATCH /roles/:key`, `POST /roles/:key/deactivate|activate`, `PUT /users/:id/roles`, `POST /users/:id/overrides`, `DELETE /users/:id/overrides/:oid` | Super Admin or Manage permissions (reason ≥ 3 chars; each write = one version) |
| `GET /chains`, `GET\|POST /chains/:key/preview` | readers (phase 5) |
| `PUT /chains/:key {steps, reason}` | Super Admin only (phase 5) |
| `GET /chains/:key/signoffs/:refId` | staff who may view the chain's module or act on a step (phase 6; registered before the reader guard) |
| `POST /versions/:v/rollback`, `PUT /settings`, `POST /super-admin/transfer[/confirm|/cancel]`, `POST /super-admin/conflicts/:id/resolve` | Super Admin only |

Rollback restores roles, grants and user access from the version snapshot; roles created later are **deactivated,
not deleted**; recorded as a new `rollback` version.

## 4. UI (v2, Identity & Access › Access control)

Tabs: **Approval chains** (phase 5: chains by section, steps with drag order, role multi-select incl. custom roles,
label, maker-checker toggle — locked on where built in, amount threshold, notify roles / L1–L5, "who acts" preview,
save with reason; Super Admin edits, everyone else read-only), **Roles** (list/filter, hierarchy tree, create / edit / copy / deactivate, panels, data scope), **Permissions**
(role selector, section → module rows × action columns, select row / column, copy from role, search, unsaved-change
highlight, save with reason → version), **User access** (extra roles, overrides with reason + expiry, "View as":
menu items and effective permissions), **History** (versions, change diff, rollback — Super Admin, typed
confirmation), **Super Admin** (current Super Admin, conflicts + resolve, transfer with OTP, engine flag + ceiling,
shadow mismatch count). Everything is read-only unless `/access/me.canManagePermissions`; Super-Admin-only controls
need `isSuperAdmin`. The link is hidden unless the user is SA / Admin / has `identity.roles · View` / Manage permissions.
The legacy *Roles & permissions* and *Operations permissions* screens are now read-only for Admin.

## 5. Not done / next phase

* Reverse sync is intentionally absent: edits made in the new model take effect only in `new` mode. Plan: run
  `shadow` on live, watch the mismatch count, then switch to `new`, then retire the legacy editors.
* Region / Team / Department data scopes are stored but only Own Franchise filters rows today (as in legacy).
