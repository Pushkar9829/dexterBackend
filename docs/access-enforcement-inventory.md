# Access enforcement inventory (RBAC phase 4, backend)

Every server-side authorization decision now goes through a catalogue key + action
(`src/modules/access/enforce.ts`: `requireAccess`, `requireAnyAccess`, `assertAccess`, `allowed`, `moduleRight`,
`globalRight`, plus the data-scope rules `ownFranchiseOnly`, `masterLevel`, `assignedComplaintsOnly`). The legacy
answer of each key is its catalogue legacy source (`legacy.ts legacyCan`): the role list the old check used is copied
verbatim into the catalogue, so `legacy` mode answers exactly as before, `shadow` logs disagreements and `new` lets
the Super Admin's grants decide. Deny responses keep the old error code (and the old wording while the legacy rule
decides). Paths below are relative to `src/modules/` unless they start with `src/`.

## Counts

| Kind | Sites | Now |
|---|---|---|
| `requireRole(...)` route guards | 13 (+23 privacy routes behind `officer`) | `requireAccess(key, action)` |
| `requireSecurityAdmin` (router-level + per route) | 14 (covering 30 routes) | `requireAccess(key, action)` per route |
| `requireMasterAccess(parts)` | 40 | same call sites; the middleware maps `parts` → Master Data key (flag-aware) |
| `blockFranchisee` | 61 | same call sites; decided by the own-franchise data scope (flag-aware) |
| Inline role comparisons in routes / services | 53 | `assertAccess` / `allowed` / data-scope rule |
| Direct legacy right calls (`canIn`, `can`, `masterAccessOf`) bypassing the flag | 19 | `moduleRight` / `globalRight` / `masterLevel` |
| File download rules (`files/access.ts`) | 25 domains + 2 bypasses | catalogue keys of the owning module |
| Kept on purpose (safety rails, maker-checker, workflow data, identity labels) | 27 | unchanged, listed in §6 |

## 1. Route guards

| File:line | Old rule | Key · action | Notes |
|---|---|---|---|
| audit/routes.ts:24, :38 | `auditRouter.use(requireSecurityAdmin)` | `identity.audit` · View | list + entry |
| audit/atmTrail.ts:31, :53 | (inherited the audit router guard) | `projects.atm-audit-trail` · View | |
| security/routes.ts:57 / :60 | `securityRouter.use(requireSecurityAdmin)` | `system.security-policy` · View / Edit | GET / PATCH /security/settings |
| security/routes.ts:64 | 〃 | `identity.user-security` · Control | unlock |
| security/routes.ts:69–80 | 〃 | `identity.devices` · View / Approve / Reject / Control | Control = deactivate |
| security/routes.ts:85 / :89 | 〃 | `identity.sessions` · View / Control | terminate = Control |
| security/routes.ts:94 | 〃 | `identity.login-history` · View | |
| security/routes.ts:100 / :104 | 〃 | `identity.alerts` · View / Close | |
| settings/routes.ts:60 | `requireSecurityAdmin` | `system.company-settings` · Edit | |
| setupcfg/routes.ts:24 (`WRITE`, 16 routes) | `requireSecurityAdmin` | `system.setup-config` · Edit | |
| workflow/routes.ts:144 | `requireSecurityAdmin` (PATCH /workflow/config) | `system.setup-config` · Edit | |
| workflow/routes.ts:156 | `requireSecurityAdmin` (escalations/run) | `system.setup-config` · Edit | same key as the frontend |
| sitemeta/routes.ts:38 | `requireSecurityAdmin` (Master Data columns) | `system.master-columns` · Edit | the sites column chooser |
| users/routes.ts:44 (disable / enable / block / unblock) | `requireSecurityAdmin` | `identity.user-security` · Control | |
| users/routes.ts:45 (MFA reset / reset password) | `requireSecurityAdmin` | `identity.user-security` · Edit | |
| broadcast/routes.ts:71, mail/routes.ts:62 | `requireRole('Super Admin','Admin')` run-scheduler | `system.schedulers` · Control | |
| closure/routes.ts:33 | `requireRole('Super Admin','Admin')` final approval | `projects.site-closure` · Approve | maker ≠ approver stays in the service |
| netreg/routes.ts:168 | `requireRole('Super Admin','Admin')` + Franchise Approve | `franchise.network-final-approval` · Approve (+ `requireRight` unchanged) | approve / return / reject |
| privacy/routes.ts:22 `officer` (23 routes) | `requireRole('Super Admin','Admin','Legal Team')` | `privacy.compliance` View; `privacy.consent` View/Edit (consents, notices); `privacy.grievances` View/Edit; `privacy.breaches` View/Edit; `privacy.rights` View/Edit; `privacy.retention` View/Edit, deletion actions = Approve; `privacy.vendors` View/Edit | per route |
| privacy/routes.ts:38 | `requireRole('Super Admin','Admin')` PATCH settings | `privacy.settings` · Edit | new key |
| projects/routes.ts:98 / :101 | `requireRole(...CRM_ROLES)` | `projects.crm-desk` · Edit / Assign | new key |
| projects/routes.ts:104 / :107 | `requireRole('Super Admin','Admin','Project Head')` close / restore | `projects.project-lifecycle` · Close / Control | new key |
| support/routes.ts:71 / :103 | `requireRole(...SUPPORT_ROLES)` export / assign | `comm.support-desk` · Export / Assign | actions added |
| transfers/routes.ts:56 | `requireRole('Super Admin')` NOC override | `franchise.transfer-final-approval` · Control | |
| transfers/routes.ts:66, :102 | `requireRole('Super Admin')` transfer / exit approval | `franchise.transfer-final-approval` · Approve | exits share the key with the frontend |
| `src/middleware/rbac.ts` `requireMasterAccess(parts)` (40 sites in sites, sitemeta, categories, sites/fundingChange) | `roles.masterAccess` ∈ parts or full | `()` → `system.master-overview`; `('project')` → `system.master-project`; `('finance')` → `system.master-accounts`; `('legal')` → `system.master-legal`; `('project','finance','legal')` → `projects.site-master`; `('project','finance')` → `system.master-funding` (new) | `req.masterAccess` = `masterLevel()` (legacy: role level; new: highest Master Data key held) |
| `src/middleware/rbac.ts` `blockFranchisee` (61 sites) | role = Franchisee | own-franchise data scope | legacy: role Franchisee; new: login role's `dataScope` = Own Franchise |
| `src/middleware/rbac.ts` `scopeFilter` | `dataScopeOf(role)` = Franchise | own-franchise data scope (rule) | |
| `requireRole`, `requireSecurityAdmin` | — | removed from `middleware/rbac.ts` | nothing can bypass the catalogue any more |

## 2. Inline checks in routes and services

| File:line | Old rule | Key · action / rule | Notes |
|---|---|---|---|
| dms/routes.ts:36 (`ADMIN_ONLY`, 6 routes) | `ADMINS.includes(role)` → `DMS_ADMIN_ONLY` | `ops.dms-admin` · Create (add) / Edit (edit, report mail) / Delete / Import (upload, template) | code `DMS_ADMIN_ONLY` kept |
| dms/routes.ts:86 | `canEdit: ADMINS.includes(role)` | `ops.dms-admin` · Edit | UI flag |
| complaints/access.ts:33 | `role === 'Engineer'` → view / work only | `ops.complaints-assigned` · View / Process + rule *assigned-only* | assigned-only = holds the key without `ops.complaints` · View (legacy: role Engineer) |
| complaints/routes.ts:67, :185, :195; extras.ts:80; service.ts:276, :296; opsdash/routes.ts:77 | `role === 'Engineer'` → own complaints only | rule *assigned-only* | record filter |
| complaints/access.ts:35, :47; routes.ts:157 | `role === 'Franchisee'` | own-franchise data scope | View Own / Raise only |
| cbr/shared.ts:125, :128, :141; opsintel/shared.ts:52 (`isFranchisee`, ~45 call sites in cbr, tds, wla, txndata, disputes, franuploads, complaints, onboarding) | `role === 'Franchisee'` | own-franchise data scope | computed once per request in `authenticate` (`req.auth.ownFranchiseOnly`) |
| me/routes.ts:19; projects/common.ts:49; payout/monthly/routes.ts:160; finance/groups.ts:137; legal/pvcService.ts:973; reports/routes.ts:168 | franchisee-only self-service | own-franchise data scope | still need `franchiseId` |
| finance/approvalChain.ts:58 | `['Super Admin','Admin']` change chain | `finance.approval-chain` · Edit | new key |
| finance/periodLock.ts:37 | `['Super Admin','Admin']` close period | `finance.period-lock` · Close | + `requireRight('Finance','Approve')` unchanged |
| finance/periodLock.ts:45 | `role === 'Super Admin'` reopen | `finance.period-lock` · Control | |
| finance/scope.ts:36 | `['Super Admin','Admin']` finance data scopes | `finance.data-scopes` · View / Edit | |
| franchises/requests.ts:95 | mapping: raise Admin/SA, decide SA | `franchise.mapping-requests` · Raise; `franchise.transfer-final-approval` · Approve | decision key shared with the frontend |
| franchises/requests.ts:96 | entity: Franchise Edit ∧ not Franchisee/Engineer/MIS; decide Admin/SA | `franchise.master` · Edit ∧ `franchise.entity-requests` · Raise; `franchise.entity-requests` · Approve | |
| franchises/requests.ts:97 | staff remap: view Franchise View ∨ master ≠ none; raise master full; decide Admin/SA | `franchise.master` View ∨ `projects.site-master` View; `system.master-overview` View; `franchise.staff-remap-requests` · Approve | |
| franchises/profile.ts:48 (`seesFullAccount`) + routes.ts:112, :131 | `['Super Admin','Admin','Finance Team']` | `franchise.bank-account` · View | unmasked account number |
| franuploads/routes.ts:22 | `UPLOAD_REVIEWERS` | `franchise.uploads` · View / Verify | |
| hrms/service.ts:190 | `STAGE_ROLES` Admin / Finance stage | `hr.expense-admin-stage` · Approve / `hr.expense-finance-stage` · Approve | code `ROLE_REQUIRED` kept |
| legal/pvcRoutes.ts:38 | `['Super Admin','Admin']` PVC policy | `legal.pvc-policy` · Edit | |
| payout/common.ts:77 (`canView/Create/Edit/Approve`, ~100 routes) | `PAYOUT_VIEW/MAKER/CHECKER` ∧ global right | `finance.payouts` · View / Create / Edit / Approve ∧ `globalRight` | payout edit / PAN (beneficiaries) = Edit; site-expense (BM) approval incl. over-limit = Approve |
| payout/common.ts (`canSignOffRules`) | `PAYOUT_CHECKER` ∧ Approve | `finance.payout-rules` · Approve | |
| payout/monthly/service.ts:604 | adjustment above threshold needs SA/Admin | `finance.payout-large-adjustment` · Approve | |
| support/routes.ts:17; service.ts:53 (`isDesk`) | `SUPPORT_ROLES.includes(role)` | `comm.support-desk` · View | routes pass `desk` in `Me` |
| support/service.ts:165 (`deskUsers`), :338 (assignee) | assignee role ∈ SUPPORT_ROLES | `comm.support-desk` · Edit (of the assignee) | |
| transfers/service.ts:355 (`assertSuperAdmin`, unused) | `role === 'Super Admin'` | `franchise.transfer-final-approval` · Approve | |
| users/service.ts:37, :92 | actor ∈ SA/Admin to give an admin role / edit an admin account | `identity.admin-accounts` · Edit | target-is-admin stays a property check |
| users/service.ts:102, :104 | actor ∈ SA/Admin for privileged fields / sign-in contact | `identity.user-security` · Edit | |
| projects/roles.ts:63 (`scopeOf`, `accessSummary`) | `masterAccessOf(role) === 'full'` | rule *Master Data level* = full | installation record scope; `accessSummary.actions` now flag-aware |
| opsintel/routes.ts RP_VIEW, DELETE /rp-rolls/:id | `opsGuard('MIS & Reports')` | `ops.rp-rolls` · View / Control | same legacy source, own key (UI agreement) |
| projects/service.ts `crmGuard` | `CRM_ROLES` (dead code) | removed | the routes use `projects.crm-desk` |
| security/service.ts `isSecurityAdmin` | `SECURITY_ADMIN_ROLES` (dead code) | removed | |

## 3. Direct legacy right calls (were not flag-aware)

| File:line | Old | Now |
|---|---|---|
| closure/routes.ts:24; projects/common.ts:41 (`anyRight`, `requireAnyRight`) | `canIn(m, act, role)` | `moduleRight` (catalogue `LEGACY_MODULE_KEY[m]`) |
| hrms/routes.ts:25, :57, :76, :117, :126, :130 | `canIn('HRMS', …)` | `moduleRight` |
| legal/routes.ts:209 | `canIn('Legal', Edit/Approve)` | `moduleRight` |
| netreg/routes.ts:134 | `canIn('Franchise','Edit')` (unmask) | `moduleRight` |
| finance/engine.ts:159, :494; finance/gst/routes.ts:114; payout/alerts/routes.ts:23 | `canIn('Finance', …)` | `moduleRight` |
| broadcast/service.ts:160; tasks/service.ts:204 | `canIn('Broadcast' / 'Tasks', 'Approve')` | `moduleRight` |
| files/routes.ts:66 | `can(role,'Create' / 'Edit')` upload | `globalRight` |

## 4. File downloads (`files/access.ts`)

| Rule | Old | Now |
|---|---|---|
| uploader | `uploadedBy === userId` | unchanged (ownership) |
| franchise user | role Franchisee → own franchise files only | own-franchise data scope |
| security admins | `SECURITY_ADMIN_ROLES` | `system.all-documents` · Download (new) |
| finance / payout files | Finance doc right ∨ PAYOUT_VIEW | `finance.sd` · Download/Create/Edit/Approve ∨ `finance.payouts` · View |
| legal | Legal doc right ∨ master legal | `legal.documents` doc actions ∨ `system.master-legal` · View |
| site, installation photos | any Master Data level | `projects.site-master` · View |
| projects | master project ∨ Reports doc right | `system.master-project` · View ∨ `mis.reports` doc actions |
| onboarding / franchise / tasks / setup / broadcast / complaints | module doc right (HRMS: Approve) | `franchise.registrations`, `franchise.master`, `comm.tasks`, `system.setup`, `comm.announcements`, `ops.complaints-dashboard` ∨ `ops.complaints` View, `hr.attendance` Approve |
| Operations domains (chargeback, failed txn, TDS, WLA, courier, EOD, CBR, cash loading, ALF, WLA indent, txn data) | `opsAllowed(module,'View')` | the module's `ops.*` key · View |
| RP rolls | MIS & Reports View ∨ MIS/Ops/Sub-Admin | `mis.ops-mis` · View ∨ `system.rp-roll-documents` · Download (new) |
| privacy | Legal Team | `privacy.grievances` · View |
| franchise uploads | Sub-Admin / Operations Team | `franchise.uploads` · View |

## 5. New catalogue keys (phase 4) — legacy rule in brackets

`franchise.network-final-approval` Approve [SA, Admin] · `franchise.mapping-requests` Raise [SA, Admin] ·
`franchise.entity-requests` Raise [all but Franchisee, Engineer, MIS Team], Approve [SA, Admin] ·
`franchise.staff-remap-requests` Approve [SA, Admin] · `franchise.bank-account` View [SA, Admin, Finance Team] ·
`projects.crm-desk` Edit, Assign [SA, Admin, Project Head, Project Team, Operations Team] ·
`projects.project-lifecycle` Close, Control [SA, Admin, Project Head] · `ops.complaints-assigned` View, Process [Engineer] ·
`finance.payout-rules` Approve [SA, Admin, Finance Team] · `finance.payout-large-adjustment` Approve [SA, Admin] ·
`finance.approval-chain` Edit [SA, Admin] · `finance.period-lock` Close [SA, Admin], Control [SA] ·
`finance.data-scopes` View, Edit [SA, Admin] · `legal.pvc-policy` Edit [SA, Admin] · `hr.expense-admin-stage` Approve [SA, Admin] ·
`hr.expense-finance-stage` Approve [SA, Admin, Finance Team] · `identity.admin-accounts` Edit [SA, Admin] ·
`system.master-funding` View [Master Data full / project / finance] · `system.master-columns` Edit [SA, Admin] ·
`system.schedulers` Control [SA, Admin] · `system.all-documents` Download [SA, Admin] ·
`system.rp-roll-documents` Download [SA, Admin, Sub-Admin, MIS Team, Operations Team] · `privacy.settings` Edit [SA, Admin].
Extended: `finance.payouts` + Create / Edit [SA, Admin, Sub-Admin, Finance Team], Approve [SA, Admin, Finance Team];
`comm.support-desk` + Assign / Export [SA, Admin, Sub-Admin]; `franchise.transfer-final-approval` + Control [SA]
(and Approve now also covers exits and mapping changes).

## 6. Kept as they are (not permissions)

| File:line | Rule | Why |
|---|---|---|
| users/service.ts:35, :91, :152, :171, :193, :214, :239; auth/service.ts:57; security/service.ts:103; access/superAdmin.ts | Super Admin uniqueness / cannot be edited, disabled, blocked, demoted or locked except by the Super Admin | phase-1 safety rails (hard-coded on purpose) |
| `src/middleware/rbac.ts` `requireAccessReader`, access/superAdmin.ts `requirePermissionAdmin` | permission screens | phase-1 rails (Manage permissions) |
| finance/approvalChain.ts `assertStageRole`, legal/pvcService.ts `assertRole` | stage role lists **stored as data** (finance approval chain, PVC policy) | **moved 2026-12-17**: now approval chains `finance.approval.<register>` / `legal.pvc.policy` through `assertChainStep` (legacy = the stored list, verbatim; default chain = the stored list, read live) — `approval-chains.md` §6 |
| hrms/service.ts, payout, nontxn, closure, franchises/requests, … `assertNotOwnRecord`, `assertChecker`, "already signed an earlier stage" | maker-checker | business rules (approver ≠ maker) |
| auth/service.ts:32 `isField` | device-approval policy for field roles | authentication policy, not module access |
| users/service.ts:41 | Franchisee user must have a franchiseId | data validation |
| cbr/daily.ts:86; legal/service.ts:27; legal/pvcService.ts:917, :920, :923, :965; privacy/service.ts:39; projects/service.ts:449–692 | labels / person type / actor kind | identity, not authorization |
| rbac/service.ts, opsperm/service.ts, projects/roles.ts `installCan` | the legacy engine itself | it is the legacy answer the flag compares against |
| opsperm/routes.ts:38 | "what would the legacy matrix say" diagnostic | read-only tool of the legacy editor |
| projects/service.ts:67, :90, :1013 | functional-role membership of an assignee | assignment validation (data) |

## 7. Franchise-app writes aligned with the app's key · action (2026-12-17)

The app (`rbac-fe/v2/src/mobile`, `useActionAccess`) shows these buttons on one catalogue key · action; the route rule
was looser. Now `requireAppAccess(key, action, legacyRule)` (`access/enforce.ts`): legacy / shadow = today's rule
verbatim (shadow logs `key · action` disagreements), new = the engine's key · action.

| Route | Today's rule (= legacy) | Key · action (= the app button) |
|---|---|---|
| `POST /my/rp-rolls` (opsintel/rpSelf.ts) | any franchise user (the `/my` router admits franchise users only) | `ops.rp-rolls` · Request |
| `POST /my/forecast/cash`, `PATCH /my/forecast/cash/:id` (forecast/routes.ts) | Operations matrix Forecasting Create or View Own | `ops.forecasting` · Create |
| `POST /txn-data` as a franchise user (txndata/routes.ts `ENTRY`) | Operations matrix Transaction Data Create or View Own | `ops.txn-data` · Create |

Scanned and already aligned (route guard = the app's key · action through `opsDecision`): `/my/cbr`,
`/my/cash-loading` (+ `/daily` counters / upsert: CBR Create), `/my/alf` (ALF Request), `/my/eod` (Routine / Cash Audit
EOD Submit), `/my/cash-submissions` (CBR / Cash Loading Create), franchise complaint raise / updates / reopen
(Complaint Raise), failed-txn raise / submit (Raise \| Verify), chargeback evidence / communication (Respond \| Verify
\| Process), WLA statement upload / withdraw (Upload \| Verify). Not governed by a catalogue key (own records,
unchanged): `/my/finance`, `/my/gst`, `/my/legal`, `/my/installations`, `/my/broadcasts` read / ack, `/my/privacy`,
`/my/pvc`, `/my/devices`. Reads left as they are: `GET /my/rp-rolls` (no check; the app screen needs `ops.rp-rolls` ·
View / View Own in `new`), `GET /my/forecast/cash/suggest` (Forecasting Create or View Own).
