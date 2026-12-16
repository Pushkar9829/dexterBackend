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
| Finance registers (SD, CLF, GST two-stage; others single-stage) | submit → verify (`finance_approval_chain.verify` roles) → approve (`…approve` roles) (`finance/approvalChain.ts`, `finance/engine.ts`) | yes | **left on its own chain** — already a stage-role list stored as data with its own editor (`finance.approval-chain · Edit`), used by 10 registers + SD refunds. Moving it would duplicate the data; next step: read its stage lists from `access_chains` |
| PVC certificates | submit → verify → approve; override (`legal/pvcService.ts assertRole`, policy roles stored as data) | yes | **left on its own policy** — `legal.pvc-policy · Edit` edits it; same reason as above |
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

## 5. Not done / follow-ups

* The finance approval chain and the PVC policy keep their own stored role lists (see §1).
* Frontend: the CBR / Cash Loading client shows the 202 "signed, waiting for the next approver" message (and does not
  cache the body as a record). The other workflow screens (ALF, disputes, WLA indent, closure, outward dak, payout
  batches) do not yet recognise the 202 body; an "awaiting second approval" badge there is a follow-up — only reachable
  in `new` mode after the Super Admin adds an extra sign-off.
* CBR / Cash Loading: correcting a franchise-submitted record before verification (`PATCH`, `Create | Verify`) and the
  franchise's own submit keep their Operations guards (they are data entry, not chain steps).
* E-mail delivery of chain notifications uses in-app notifications (with the address); routing them through the
  workflow mail templates is a follow-up.
* Frontend buttons keep their phase-4 checks (catalogue keys). In `new` mode a user who acts on a step only through a
  chain role list (no catalogue grant) is accepted by the server but may not see the button; exposing the user's
  chain steps in `/access/me` for the screens is the next step.
