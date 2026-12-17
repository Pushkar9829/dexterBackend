# RBAC rollout — deploy, switch-over, rollback, Super Admin first day

Branch `super-admin-rbac` (backend `rbac-be`, frontend `rbac-fe`). Design: `access-control-design.md`; approval chains:
`approval-chains.md`; enforcement map: `access-enforcement-inventory.md`; UI map: `rbac-fe/docs/access-ui-inventory.md`;
last full test pass: `test-report-rbac.md`.

## 1. What a deploy does by itself (nothing changes for users)

* **Insert-only migration on boot** (`server.ts` → `ensureAccessModelOnStartup` → `store.ts ensureAccessModel`):
  * `access_settings` `default` is created with `engine: 'legacy'`, `ceiling: true` **only if missing**.
  * `access_roles`, `access_grants`, `access_users` are derived from the legacy module rights, Operations matrix,
    functional roles and employee mappings — only missing documents / role·key pairs are inserted. Nothing is updated,
    nothing is deleted, no legacy collection is written.
  * `access_chains`: the 17 approval chains with their default steps (= today's route guards and maker-checker).
  * `email_templates` `ACCESS_CHAIN_STEP_DUE` (chain "sign-off due" e-mail), insert-only (an edited copy is kept).
  * A version is recorded in `access_versions` when something was inserted (the first one is the rollback point
    "Initial migration …").
  * A failure is logged (`access model migration failed`) and does not stop the server; the legacy rules keep deciding.
* With `engine: 'legacy'` every server check and every UI check answers exactly as before (verified by the parity
  tests, `test-report-rbac.md`). `GET /access/me` adds `keys`, `pages`, `chains` that the UI ignores in legacy mode.
* Order: deploy the **backend first** (the frontend falls back to the legacy rules while `/access/me` lacks `chains`),
  then the frontend.

Checks after the deploy (Super Admin, Identity & Access › Access control):

1. Super Admin tab: exactly one Super Admin, no conflict banner; engine = **legacy**.
2. Roles / Matrix tabs show the migrated grants; History shows the migration version.
3. Approval chains tab: 17 chains, none marked "custom".
4. Server log has no `access model migration failed`.

## 2. Switch-over: legacy → shadow → new

The flag lives in the database (`access_settings.engine`), not in `.env`. Only the Super Admin changes it
(Access control › Super Admin tab, or `PUT /access/settings { engine, reason }`); every change is audited.

| Step | Engine | Who decides | What to do |
|---|---|---|---|
| 0 | `legacy` | legacy rules | Deploy. Super Admin reviews roles, grants, users, chains (no behaviour change yet). Edits made now take effect only at step 2. |
| 1 | `shadow` | legacy rules | Every check is ALSO computed by the new engine; disagreements go to `access_shadow_log` (Access control › Super Admin tab › shadow log, `GET /access/shadow-log`, 7-day counter in `GET /access/settings`). Run at least one full business cycle (a month-end: payouts, monthly EOD, finance close). |
| 2 | `new` | Super Admin's grants + chains | Switch when the shadow log is empty **or** every remaining entry is an intended change (a grant / chain edit the Super Admin made on purpose). |

Reading the shadow log: `key` = catalogue key (or `chain:<chainKey>` for approval chains, `rule:<name>` for data-scope
rules), `legacy` / `engine` = the two answers, `source` = the route or check. `legacy: true, engine: false` = the
user would LOSE access in `new` mode; `legacy: false, engine: true` = would GAIN access. Fix unintended entries by
editing grants / user roles / chains, then clear and watch again.

In `new` mode the UI also follows the engine (`/access/me`): menus, page guards, buttons, and the approval buttons of
the 17 chains (`canChain`), so a user approved through a chain role list sees the button.

## 3. Rollback

* **Behaviour rollback (instant, no deploy):** set the engine back to `legacy` (Super Admin tab or
  `PUT /access/settings { engine: 'legacy', reason }`). Server and UI return to the legacy rules on the next request
  (caches expire within 10 s). Nothing in the access collections needs to be undone. Pending chain sign-offs stay
  stored but are ignored in legacy mode (the next approver completes the transition as before).
* **Configuration rollback:** Access control › History → pick a version → Roll back (Super Admin, with a reason).
  Restores roles, grants, user access and approval chains of that version and records a new version (a rollback can
  itself be rolled back). A version from before phase 5 restores the default chains.
* **Code rollback:** redeploying the previous release is safe: the new collections (`access_*`) are simply unused by
  old code; legacy collections were never written. Re-deploying this release later re-runs the insert-only migration
  (keeps whatever is stored).
* Super Admin lock-out: the Super Admin always passes every check (`role === 'Super Admin'`) except a conflicting
  duplicate, which the conflict banner resolves; the Super Admin cannot be edited, deactivated or demoted through the
  access screens (phase 1 protections).

## 4. Super Admin — first-day checklist

1. Sign in, open Identity & Access › Access control. Confirm you are the only Super Admin; resolve any conflict banner
   (`POST /access/super-admin/conflicts/:userId/resolve`).
2. Super Admin tab: engine `legacy`, ceiling on. Note the migration version number (rollback point).
3. Roles tab: check each login role's data scope (Franchisee = Own Franchise) and panels; deactivate roles that are
   not used; create custom roles you need (copy an existing role to start from its grants).
4. Matrix tab: review grants per section; anything you change gets a reason and a version.
5. User access tab: check users with extra roles / overrides migrated from the employee mappings; use "View as" on a
   few users (Operations, Finance, CRM, Franchisee, Engineer) and compare their menu with today's.
6. Approval chains tab: decide per workflow who verifies / approves (role lists, "…or anyone holding"), extra
   sign-offs and amount thresholds, and who is notified (roles, L1–L5). Use "Who acts at each step" before saving.
   Check that the e-mail template "Approval chain – sign-off due" (Setup › Workflow › E-mail templates) reads well.
7. Switch to `shadow`; tell the team nothing changes. Review the shadow log daily; after a full cycle with no
   unintended entries switch to `new`, announce it, and keep the shadow log open for the first days.
8. Keep `legacy` as the instant way back (section 3).

Not routed through the engine (unchanged in every mode, see `access-enforcement-inventory.md`): Super Admin
protections, the workflows' own maker-checker checks, the finance two-stage approval chain and the PVC policy role
lists (both still edited on their own screens — `approval-chains.md` §5).
