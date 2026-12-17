# Approval chains (RBAC phase 5) — maker / checker / approver per workflow

Branch `super-admin-rbac`. Code: `src/modules/access/chainCatalog.ts` (registry + defaults), `src/modules/access/chains.ts`
(storage, validation, engine, route / service helpers), `src/modules/access/store.ts` (`setChain`, versions, rollback),
routes in `src/modules/access/routes.ts`. Tests: `tests/access-chains.test.ts`. UI: v2 Identity & Access › Access
control › **Approval chains** (`v2/src/modules/admin/access/ChainsTab.tsx`).

## 1. Inventory — every multi-step workflow with role-based steps

Paths relative to `src/modules/`. "MC" = maker-checker check in the workflow code (always kept).

| Workflow | Steps → today's rule (file) | MC | Chain |
|---|---|---|---|
| CBR / Cash Loading records | franchise submit `Submit` (self router) / staff submit `Submit\|Create` → CRM verify or submit-for-approval `Verify` → return `Verify\|Approve` → Admin approve `Approve` → locked; reject `Verify\|Approve` (+ `Approve` at Pending Approval) (`cbr/routesFactory.ts`, `cbr/engine.ts`) | verify ≠ maker; approver ≠ maker / verifier | **`ops.cbr.record`, `ops.cash-loading.record` — wired** |
| Routine / Cash Audit EOD | CRM verify (docket) `Verify` → events / cash ack → Admin approve `Approve`; return / reject `Verify\|Approve` (`eod/routes.ts staffAct`, `eod/service.ts`) | yes | **`ops.routine-eod.request`, `ops.cash-audit-eod.request` — wired** |
| Monthly EOD | verify `Verify` → approve `Approve` (`eod/routes.ts`, `eod/monthly.ts`) | verifier did no correction; approver ≠ verifier | **`ops.monthly-eod.month` — wired** |
| ALF register | request → verify `Verify\|Review` → approve & disburse `Approve` → recoveries → close; reject `Verify\|Approve` (`alf/routes.ts`, `alf/service.ts`) | yes | **`ops.alf.request` — wired** (multi-sign on approve, amount = requested) |
| BM / SF cash forecast | submit `Analyze` → approve / reject `Approve` (bulk) (`forecast/routes.ts`) | preparer skipped (soft) | **`ops.forecasting.cash` — wired** (single sign: bulk) |
| ALF forecast | submit `Analyze` → approve / reject / reverse `Approve` (bulk) | preparer skipped | **`ops.forecasting.alf` — wired** (single sign: bulk) |
| Failed txn dispute | raise → verify `Verify` → process `Process` → approve `Approve` → bank → resolve → close; return `Verify\|Process\|Approve`, reject `Verify\|Approve` (`disputes/ftd.ts`) | yes (approver ≠ all earlier actors) | **`ops.field-dispute.case` — wired** (multi-sign on approve) |
| Charge back dispute | intake → data verify → evidence → evidence check (CRM) → financial review `Review` → approve `Approve` / send back `Approve` → bank (`disputes/chargeback.ts`) | yes | **`ops.chargeback.case` — wired** (review + approve; multi-sign on approve). Intake / CRM steps left on their guards (desk work, not approvals) |
| Complaints | CRM check of the app complaint `work` (no approval) → assign → resolve `work` → **CRM verify / close `verify`** → reopen (`complaints/routes.ts`, `complaints/access.ts`) | verifier ≠ resolver | **`ops.complaints.crm-check` — wired** (verify / close). The CRM submit (`/submit`, guard `work`) stays legacy: `work` is shared with the engineer assigned-only queue (resolve, updates) and is not an approval. Levels L1–L3 = SLA escalation e-mails, not approvals |
| Non-TXN penalty | amount `Process` → review `Review` (advisory) → decision `Approve` (bulk) (`nontxn/routes.ts`) | decider ≠ amount maker | **`ops.penalty.decision` — wired** (single sign: bulk) |
| Site closure & FNF | initiate → checklist → FNF (Finance Edit) → payment → request approval → **final approval** `projects.site-closure · Approve` (`closure/routes.ts`) | decider ≠ initiator / FNF / payer / requester | **`projects.site-closure.fnf` — wired** (multi-sign, amount = FNF net) |
| WLA indent | submit `Create` → review `Review` (advisory) → approve `Approve` → issue / withdraw `Process`; reject `Approve\|Review` (`wlaindent/routes.ts`) | approver ≠ creator / submitter | **`ops.wla-indent.indent` — wired** (multi-sign on approve, amount = indent) |
| Outward dak | dispatch → admin approval `Postal / Courier · Control` (`courier/routes.ts`) | approver ≠ dispatcher | **`ops.postal.outward` — wired** (multi-sign) |
| HRMS expense claim | Senior → HR → Admin (`hr.expense-admin-stage`) → Finance (`hr.expense-finance-stage`); route `HRMS · Approve` (`hrms/service.ts decideClaim`) | claimant never signs; one person one stage | **`hr.expenses.claim` — wired** (each stage = a step; the HRMS · Approve route guard stays) |
| Monthly payout batch | submit `finance.payouts · Edit` → approve / reject `Approve` → release `Approve` (+ baseline right) (`payout/monthly/routes.ts`) | checker ≠ maker / submitter | **`finance.payouts.batch` — wired** (multi-sign on approve) |
| Finance registers (SD, CLF, GST two-stage; others single-stage) | submit → verify (`finance_approval_chain.verify` roles) → approve (`…approve` roles); SD refund approve = approve roles (`finance/approvalChain.ts assertStageRole`, `finance/engine.ts`, `finance/sd/index.ts`) | yes | **`finance.approval.security-deposits`, `finance.approval.clf`, `finance.approval.gst-invoices` — wired** (§6: default = the stored lists, read live) |
| PVC certificates | submit → verify → approve; modification request (verifier or approver); override / waiver / revoke (`legal/pvcService.ts assertRole`, policy roles stored as data) | yes | **`legal.pvc.policy` — wired** (Verify / Approve / Override; modify = Verify \| Approve; §6) |
| Payout adjustments | add → decide; above `PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE` needs `finance.payout-large-adjustment` (`payout/monthly/service.ts`) | yes | left on phase-4 keys (the threshold is env-configured; the line-level decision has no batch-level record hook) |
| Payout business model (BM sites, site changes, BM expenses; auto-approval limit from payout rules) | `canApprove` (`payout/business/service.ts`) | yes | left on `finance.payouts · Approve` (phase 4); single-decision approvals |
| Onboarding / KYC / LOI | application status (`Onboarding · Edit/Approve`), KYC review / decision, legal document review (`Legal · Approve`) | yes | left on module rights (phase 4): single approver, the status machine is document-driven (KYC must be approved first) |
| Franchise transfers / exits | NOC → acceptance → CRM verify (`Franchise · Approve`) → final approval (`franchise.transfer-final-approval`) | requester ≠ verifier / approver | left on phase-4 keys (multi-stage stage machine with NOC override; a later phase can bind it) |
| Mapping / entity / staff-remap requests, network registrations, installation admin approval, site payout mapping | single decision | yes | left on phase-4 keys (one approver, no chain) |
| DMS Database | admin-only writes (`ops.dms-admin`) | — | not a workflow (single actor) |
| Workflow engine (`workflow/service.ts emitWorkflow`) | creates the next task + e-mails | — | makes **no** authorization decision (advisory tasks); untouched |

## 2. Model — `access_chains`

One document per chain key: `{ key, steps[], updatedBy, updatedAt }`. A step:

| Field | Meaning |
|---|---|
| `id` | stable id (sign-off bookkeeping) |
| `step` | the workflow transition it gates (one of the chain's bindings: `Submit`, `Verify`, `Review`, `Process`, `Approve`, `Release`, HRMS `Senior`/`HR`/`Admin`/`Finance`) |
| `label` | free text (custom step names) |
| `roleKeys[]` | access roles whose holders act (login, `ops:*`, `project:*`, `custom:*`; active roles only, incl. extra roles) |
| `alternatively[]` | …or anyone holding one of these catalogue `key · action` (any of). **Default = today's route guard** |
| `minDistinctFromPrevious` | maker-checker: actor ≠ every earlier actor of the record and every earlier sign-off. Forced on where the workflow has a built-in check (it cannot be switched off) |
| `minAmountPaise` | extra sign-off only when the record amount ≥ this (chains with an amount; never on the first step of a transition) |
| `notify` | `{ roles[], levels[] }`: in-app notification (with e-mail address) to holders of the roles and to L1–L5 of the signer's reporting line when the step becomes due |

**Bindings** (registry, code): per transition the default alternatives, today's rule (text), built-in maker-checker,
`multiSign` (the handler has the record before the transition: extra sign-offs / thresholds allowed) and `ceiling`
(payouts: the baseline right is also required on the permission path when the ceiling is on).

Validation (`validateSteps`): known transition, workflow order kept (drag in the UI cannot reorder transitions),
every transition keeps ≥ 1 step, extra steps only on multi-sign transitions, thresholds only on later sign-offs of a
chain with an amount, ≥ 1 role or permission per step, roles / keys / actions exist, levels 1–5.

**Defaults** — seeded INSERT-ONLY (`ensureChains`, called by `ensureAccessModel` at boot and in the seed): one step per
transition, no role list, `alternatively` = today's guard, maker-checker as today. Existing documents are never
overwritten.

**Versions** — chains are part of the `access_versions` snapshot (`snapshot.chains`), diffs are `type: 'chain'`, a
save is a `kind: 'chains'` version with the reason; rollback restores the chains of the target version (a version from
before phase 5 = the defaults).

## 3. Engine (`chains.ts`)

* `chainStep(chainKey, binding, record?)` → the due step: index, roles, alternatively, `excludedUserIds`
  (maker-checker), sign-offs collected, remaining applicable steps.
* `assertChainActor(user, chainKey, stepIndex, record?, signedIds?)` → 403 `CHAIN_STEP_FORBIDDEN` unless the user may
  act, 403 `MAKER_CHECKER` when the step needs a distinct actor and the user already acted.
* `stepEligible(user, def, step)`: own-franchise users never act on staff steps (data-scope rule), assigned-only
  engineers never verify complaints, Super Admin always, else role list ∪ alternatively (engine `can`, ceiling as
  above). Role-list holders are explicit Super Admin decisions and are not capped by the baseline ceiling.
* Flag (`access_settings.engine`):
  * `legacy` — `chainGuard` / `assertChainStep` run **today's guard unchanged**; `chainSignoff` proceeds. Exactly as before.
  * `shadow` — today's guard decides; the chain's answer is computed and a disagreement is logged
    (`access_shadow_log` key `chain:<chainKey>`, action = transition).
  * `new` — the chain decides (route level: eligible for a step of that transition; with the record: the due step,
    maker-checker, sign-offs).
* `chainGuard(chainKey, binding(s), ...legacyGuards)` route guard; `assertChainStep(who, chainKey, binding(s), legacy, record?)`
  inline; `chainSignoff(who, chainKey, binding, record)` for multi-sign transitions — stores the signature and returns
  **202** `{ pendingApproval: true, signed[], next, remaining }` while further applicable steps remain; the last signer
  runs the transition. Sign-offs live in `access_chain_signoffs` per (chain, record, transition, round); the round
  changes when the record goes round again (returned / resubmitted), which discards old signatures.
* Kept in every mode: the workflows' own maker-checker checks (they still compare the final signer with the record's
  makers), status machines, data scopes, the HRMS · Approve route guard.

## 4. API

| Route | Who |
|---|---|
| `GET /access/chains` | access readers (Super Admin, Admin, `identity.roles · View`, permission managers) — registry + current + default steps |
| `GET /access/chains/:key/preview`, `POST /access/chains/:key/preview {steps}` | readers — eligible users per step (sample of 12 + count) |
| `PUT /access/chains/:key {steps, reason}` | **Super Admin only** — one version per save |
| `POST /access/versions/:v/rollback` | Super Admin (restores chains too) |

## 5. Phase 6 — chain-aware UI, 202 handling, notifications

* **`GET /access/me` → `chains`**: `{ [chainKey]: { [transition]: boolean } }` for the signed-in user, computed for the
  flag mode (`chains.ts chainsOf`): `new` → the stored chain (`stepEligible`: role lists ∪ alternatively, own-franchise
  and assigned-only rules); `legacy` / `shadow` → today's rule (the transition's route guard via `legacyCan`, payouts
  baseline ceiling, Franchisee / Engineer rules) without shadow logging. With the default chains the answer is the
  same in all three modes for every seeded user (test `access-rbac-phase6`). The frontend's `canChain(chainKey,
  transition, legacy)` (rbac-fe `src/lib/access.ts`) uses it in `new` mode only; legacy / shadow keep the old checks.
  Record rules (maker-checker, thresholds, sign-offs given) stay server-side.
* **202 body**: `{ pendingApproval, chain, refId, signed[], next, nextWho[], remaining, message }`, message
  `Your approval is recorded — waiting for "<next step>" (<roles / permissions>).`
* **`GET /access/chains/:key/signoffs/:refId`** (any signed-in staff user who may view the chain's module or act on a
  step; own-franchise users 403): per transition with stored signatures → `signed[]` and `waitingFor { label, who[] }`.
  Empty when nothing is pending (always outside `new`; the last signer deletes the record). A stored round that the
  record has left (returned / resubmitted) is still listed until the next sign-off overwrites it — the UI shows the
  card only while the record is at the signing status.
* **Notifications**: a due step (notify roles + L1–L5 of the signer's line, the signer excluded) is e-mailed through the
  workflow mail path (`queueEmail`: email log, provider after commit, in-app notification per address) with template
  `ACCESS_CHAIN_STEP_DUE` (Setup › Workflow › E-mail templates, "Approval chain – sign-off due"; inserted insert-only by
  `ensureChains` and on first use; never picked by `emitWorkflow`). Template switched off → in-app only. Recipients
  without an e-mail address → in-app only.
* **Frontend**: buttons of the 17 chains use `canChain` (since §6 also the Finance two-stage stages and the PVC steps); the 9 multi-sign screens (CBR, Cash Loading, ALF, field
  dispute, chargeback, WLA indent, outward dak, site closure, payout batch) treat a 202 as "recorded" (info toast,
  record re-read) and show the collected sign-offs (`v2/src/shell/ChainSignoffs.tsx`). `api()` throws a 202
  `pendingApproval` body as `PendingApprovalError`, so no store caches it as a record. Single-sign chains (EOD,
  monthly EOD, forecasting, complaints, penalty, HR expense stages) never answer 202.

## 6. Finance approval chain and PVC policy as approval chains (follow-up, 2026-12-17)

Earlier decision (phase 6) was to leave both on their own stores. They are now chains, **without changing legacy
behaviour and without copying the data**:

| Chain | Bindings | Today's rule (= legacy check, unchanged) | Callers |
|---|---|---|---|
| `finance.approval.security-deposits` / `.clf` / `.gst-invoices` | `Verify` (Finance verification), `Approve` (final approval) | `finance_approval_chain.<register>.verify / .approve` (login roles; default Finance Team / Super Admin, Admin) | `assertStageRole` in verify / approve / reject of the three two-stage registers + SD refund approve; `GET /finance/approvals` `canAct` (`stageAllowed`) |
| `legal.pvc.policy` | `Verify` (start / verify / reject), `Approve` (final approval), `Override` (override / waiver grant, revoke) | PVC policy `verifierRoles`, `approverRoles`, `overrideRoles`; a modification request = verifier ∪ approver | `assertRole` in `pvcService.ts` (modify = bindings `Verify \| Approve`) |

* **Registry** (`chainCatalog.ts`): the defs carry `legacyRoles` (`{ store: 'finance.approval-chain', register }` /
  `{ store: 'legal.pvc-policy' }`). Bindings have no `alternatively` (the rule is a role list), maker-checker built in
  on Verify / Approve (the services' own submitter / verifier / approver checks stay in every mode), single-sign (the
  services decide without a chain record; no thresholds, no 202).
* **Defaults = the stored lists, read live** (`chains.ts legacyRoleLists` / `defaultStepsOf`): Verify roleKeys =
  `verify` (or `verifierRoles`), Approve = `approve` (`approverRoles`), Override = `overrideRoles` (login role keys =
  role names). These chains are **not seeded** into `access_chains`; without a stored document the chain *follows its
  store* (`GET /access/chains` → `followsStore: true`, UI badge "follows Finance" / "follows PVC policy"). So in every
  mode, with nothing saved, the chain answer equals today's stored list (tests: parity for every seeded user ×
  register / PVC × stage, `assertStageRole` outcomes identical in legacy and new).
* **Super Admin rule**: on these chains the Super Admin acts only when listed (as today — Finance verification is
  Finance Team by default, PVC verification Legal Team). `stepEligible` skips the Super Admin bypass for `legacyRoles`
  chains; `/access/me chains` and the UI's `canChain` follow (the UI no longer short-cuts the Super Admin when the
  server sent a row).
* **Flag**: `assertStageRole` / `assertRole` call `assertChainStep(actor, chainKey, binding, legacy)`, `legacy` = the
  old check verbatim (same messages and codes `APPROVAL_STAGE` / `PVC_ROLE`). legacy → the stored list decides; shadow
  → the stored list decides, a disagreement with the chain is logged as `chain:finance.approval.<register>` /
  `chain:legal.pvc.policy`; new → the chain decides (`CHAIN_STEP_FORBIDDEN`). Finance's `System` actor still passes.
* **Editing in Access control** (Super Admin, `PUT /access/chains/:key` with a reason): stores the document → the
  chain no longer follows the store and decides in `new` mode only. Saving the unchanged default ("Defaults" button)
  deletes the document = follow the store again. Versions: a save is a `chains` version (diff `type: 'chain'`);
  rollback to a version in which the chain was not stored deletes the document (follows the store again).
* **Old editors — decision: read-only with a link in `new`, unchanged in legacy / shadow** (no write-through).
  Write-through was rejected: it would overwrite whatever the Super Admin configured in the chain (extra roles,
  alternatives, notify) from a role-list screen with less information, and two editors would write the same data. With
  the chosen design there is one source per mode: legacy / shadow → the old store (edited on its screen exactly as
  before; the chain follows it while not saved, and the editor save clears the chain cache); new → the chain.
  * Finance › Controls › Approval chain: `GET /finance/approval-chain` adds `engine`, `managedByAccessChains` and
    per item `chainKey`; `PUT /finance/approval-chain/:key` answers **409 `CHAIN_MANAGED`** in `new` ("Managed in
    Access control › Approval chains"). The card shows that link (`/governance/access?tab=chains&chain=…`) and the
    stored lists read-only.
  * Legal › PVC › Policy: `PUT /legal/pvc-compliance/policy` answers **409 `CHAIN_MANAGED`** in `new` only when the
    body changes `verifierRoles` / `approverRoles` / `overrideRoles`; every other policy field stays editable. The
    role checkboxes are read-only with the same link in `new`.
* Switch-over note: before `new`, the Super Admin either leaves the chains following the stores (no change at all)
  or saves them in Access control; in `shadow` the log shows exactly where a saved chain differs from the store.
* Tests: `tests/access-franchise-app-chains.test.ts` (registry, not seeded, defaults = stored lists, parity, Super
  Admin change effective in `new` only with shadow logging, CHAIN_MANAGED in `new` / editor working in legacy with
  the chain following it, PVC override roles change, versions + rollback back to following, unchanged default keeps
  following). `access-chains` / `access-rbac-phase6` include the four new chains in their parity checks.

## 7. Not done / decisions

* Payout adjustments, payout business model, onboarding / KYC / LOI, transfers / exits, single-decision requests: on
  phase-4 keys (see §1).
* CBR / Cash Loading: correcting a franchise-submitted record before verification and the franchise's own submit keep
  their Operations guards (data entry, not chain steps).
