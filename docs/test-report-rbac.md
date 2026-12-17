# RBAC test report — branch `super-admin-rbac` (follow-up, 2026-12-17)

Latest pass after "franchise write routes use access keys; Finance approval chain + PVC policy as approval chains".
Every `tests/*.test.ts` file run on its own (`npx vitest run <file>`, in-memory MongoDB replica set per run, Windows
dev laptop). Typecheck: `npx tsc --noEmit -p tsconfig.build.json` clean, `-p tsconfig.json` (incl. tests) clean;
frontend `cd v2 && npx tsc --noEmit -p .` clean.

**Summary: 90 files, 696 tests, 696 passed, 0 failed.**

Changes in this pass
* New `access-franchise-app-chains.test.ts` (12): franchise-app writes (`/my/rp-rolls`, `/my/forecast/cash`,
  franchise `POST /txn-data`) — legacy unchanged with the keys revoked, shadow logs per key, new = 403 when revoked /
  allowed when granted; Finance approval chain + PVC policy chains — not seeded, defaults = stored lists, parity for
  every user × register / PVC × stage and identical `assertStageRole` outcomes in legacy and new, Super Admin change
  effective only in new (shadow logged), old editors 409 `CHAIN_MANAGED` in new and working in legacy, versions +
  rollback, unchanged default keeps following the store.
* `access-chains.test.ts`: the seeded-chains check excludes the 4 store-following chains; the defaults-parity loop
  covers them (legacy = the stored role list). 0 mismatches.
* `access-rbac-phase6.test.ts`: the Super Admin is not expected on Finance verification / PVC verification (as today —
  role lists Finance Team / Legal Team); legacy = shadow = new `/access/me chains` for every seeded user still holds.
* Parity tests (`access-engine`, `access-enforcement`, `access-chains`, `access-rbac-phase6`): 0 mismatches.

| File | Tests | Pass | Fail |
|---|---|---|---|
| access-chains.test.ts | 6 | 6 | 0 |
| access-diff.test.ts | 2 | 2 | 0 |
| access-enforcement.test.ts | 8 | 8 | 0 |
| access-engine.test.ts | 9 | 9 | 0 |
| access-franchise-app-chains.test.ts | 12 | 12 | 0 |
| access-rbac-phase6.test.ts | 6 | 6 | 0 |
| access-super-admin.test.ts | 6 | 6 | 0 |
| alf-forecast-1612.test.ts | 5 | 5 | 0 |
| apna-app.test.ts | 5 | 5 | 0 |
| auth.test.ts | 15 | 15 | 0 |
| broadcast-schedule.test.ts | 9 | 9 | 0 |
| business-legal-projects.test.ts | 10 | 10 | 0 |
| business-onboarding-hrms.test.ts | 7 | 7 | 0 |
| business-reports-privacy.test.ts | 11 | 11 | 0 |
| business-tasks-broadcast-mail.test.ts | 6 | 6 | 0 |
| calling-module-1612.test.ts | 8 | 8 | 0 |
| cash-box-type.test.ts | 4 | 4 | 0 |
| cbr-crm-review-1612.test.ts | 4 | 4 | 0 |
| cbr-daily-digest.test.ts | 4 | 4 | 0 |
| cbr-delete-1512.test.ts | 2 | 2 | 0 |
| chargeback-form-1412.test.ts | 1 | 1 | 0 |
| complaint-type-master.test.ts | 6 | 6 | 0 |
| complaint-uat-1512.test.ts | 8 | 8 | 0 |
| complaint-uat-1612.test.ts | 4 | 4 | 0 |
| dak-outward-uat-1612.test.ts | 3 | 3 | 0 |
| dms-database-1612.test.ts | 6 | 6 | 0 |
| ensure-defaults.test.ts | 6 | 6 | 0 |
| eod-cbr-attach.test.ts | 5 | 5 | 0 |
| eod-crm-uat-1612.test.ts | 5 | 5 | 0 |
| finance-calc.test.ts | 12 | 12 | 0 |
| finance-gst-engine.test.ts | 12 | 12 | 0 |
| finance-overage-icici-1411.test.ts | 6 | 6 | 0 |
| finance-payout.test.ts | 14 | 14 | 0 |
| finance-registers.test.ts | 13 | 13 | 0 |
| finance-spec.test.ts | 6 | 6 | 0 |
| fix-round.test.ts | 4 | 4 | 0 |
| franchise-dossier.test.ts | 5 | 5 | 0 |
| franchise-forecast-rprolls-1412.test.ts | 5 | 5 | 0 |
| franchise-profile-requests.test.ts | 8 | 8 | 0 |
| franchise-search-transfers.test.ts | 3 | 3 | 0 |
| franchise-uploads.test.ts | 6 | 6 | 0 |
| gaps-hrms-push.test.ts | 4 | 4 | 0 |
| gaps-network.test.ts | 4 | 4 | 0 |
| gaps-ops.test.ts | 9 | 9 | 0 |
| gaps-payout.test.ts | 8 | 8 | 0 |
| gaps-security.test.ts | 6 | 6 | 0 |
| hrms-expense-heads.test.ts | 6 | 6 | 0 |
| integrations.test.ts | 19 | 19 | 0 |
| kyc-doc-review-0812.test.ts | 3 | 3 | 0 |
| legal-gaps.test.ts | 8 | 8 | 0 |
| local-import.test.ts | 2 | 2 | 0 |
| mail-link-filters.test.ts | 6 | 6 | 0 |
| monthly-eod-1612.test.ts | 4 | 4 | 0 |
| monthly-eod-ffm-sf.test.ts | 4 | 4 | 0 |
| my-accounts.test.ts | 2 | 2 | 0 |
| netreg.test.ts | 5 | 5 | 0 |
| nontxn-penalty-1411.test.ts | 11 | 11 | 0 |
| onboarding-kyc.test.ts | 6 | 6 | 0 |
| onboarding-master-apps.test.ts | 6 | 6 | 0 |
| operations-a-alf.test.ts | 8 | 8 | 0 |
| operations-a-eod.test.ts | 9 | 9 | 0 |
| operations-a.test.ts | 12 | 12 | 0 |
| operations-b-cases.test.ts | 9 | 9 | 0 |
| operations-b-data.test.ts | 10 | 10 | 0 |
| operations-spec-gaps.test.ts | 15 | 15 | 0 |
| ops-followups.test.ts | 11 | 11 | 0 |
| opsdash-mis.test.ts | 16 | 16 | 0 |
| payout-alert-reviews.test.ts | 3 | 3 | 0 |
| pvc-compliance.test.ts | 12 | 12 | 0 |
| rbac.test.ts | 11 | 11 | 0 |
| realtime-gaps-0812.test.ts | 3 | 3 | 0 |
| rprolls-hamp-1612.test.ts | 6 | 6 | 0 |
| security-hardening-ops.test.ts | 20 | 20 | 0 |
| security-hardening.test.ts | 25 | 25 | 0 |
| settings-company.test.ts | 7 | 7 | 0 |
| setup-config.test.ts | 12 | 12 | 0 |
| site-closure-fnf.test.ts | 10 | 10 | 0 |
| site-flow-e2e.test.ts | 11 | 11 | 0 |
| site-meta.test.ts | 14 | 14 | 0 |
| sites-installation-spec.test.ts | 18 | 18 | 0 |
| small-items.test.ts | 11 | 11 | 0 |
| storage-mongo.test.ts | 2 | 2 | 0 |
| support-tickets.test.ts | 13 | 13 | 0 |
| tasks-filters.test.ts | 8 | 8 | 0 |
| tds-monthly-1412.test.ts | 3 | 3 | 0 |
| txn-card-upi-1512.test.ts | 5 | 5 | 0 |
| uat-0612-onboarding.test.ts | 5 | 5 | 0 |
| wla-indent-1411.test.ts | 5 | 5 | 0 |
| wla-upload-1512.test.ts | 1 | 1 | 0 |
| workflow.test.ts | 11 | 11 | 0 |

## Previous pass (phase 6)


Every `tests/*.test.ts` file run on its own (`npx vitest run <file>`, in-memory MongoDB replica set per run, Windows
dev laptop). Typecheck: `npx tsc --noEmit -p tsconfig.build.json` clean (also `-p tsconfig.json` incl. tests clean).

**Summary: 88 files, 682 tests, 682 passed, 0 failed.**

Notes
* `payout-alert-reviews.test.ts`: the old expectation (Sub-Admin may not review, Finance View only) predates client
  UAT 07.12 — commit 7b7e8f5 "Sub-Admin default Finance Create/Edit" (`src/modules/rbac/defaults.ts`) intentionally
  gave Sub-Admin Finance Create / Edit. The test now expects the Sub-Admin review to succeed and checks the 403 with
  MIS Team (Finance View / Create, no Edit / Approve).
* `integrations.test.ts`: run 5 extra times in a row — 19/19 each time (and green in this pass and the earlier
  baseline pass). The earlier one-off failure did not reproduce; no test change.
* Parity in each flag mode: `access-rbac-phase6.test.ts` checks, for legacy, shadow and new, that the flag-aware
  `allowed()` equals the legacy rule for every seeded user × catalogue key × action (no shadow log entries), and that
  `/access/me chains` is identical in all three modes with the default chains. `access-engine`,
  `access-enforcement` and `access-chains` carry the phase 2-5 parity checks (new engine vs legacy, data-scope /
  file access, chain defaults vs route guards).

| File | Tests | Pass | Fail | Duration (incl. DB start) |
|---|---|---|---|---|
| access-chains.test.ts | 6 | 6 | 0 | 32 s |
| access-enforcement.test.ts | 8 | 8 | 0 | 27 s |
| access-engine.test.ts | 9 | 9 | 0 | 42 s |
| access-rbac-phase6.test.ts | 6 | 6 | 0 | 52 s |
| access-super-admin.test.ts | 6 | 6 | 0 | 25 s |
| alf-forecast-1612.test.ts | 5 | 5 | 0 | 30 s |
| apna-app.test.ts | 5 | 5 | 0 | 24 s |
| auth.test.ts | 15 | 15 | 0 | 25 s |
| broadcast-schedule.test.ts | 9 | 9 | 0 | 31 s |
| business-legal-projects.test.ts | 10 | 10 | 0 | 33 s |
| business-onboarding-hrms.test.ts | 7 | 7 | 0 | 33 s |
| business-reports-privacy.test.ts | 11 | 11 | 0 | 31 s |
| business-tasks-broadcast-mail.test.ts | 6 | 6 | 0 | 31 s |
| calling-module-1612.test.ts | 8 | 8 | 0 | 31 s |
| cash-box-type.test.ts | 4 | 4 | 0 | 30 s |
| cbr-crm-review-1612.test.ts | 4 | 4 | 0 | 31 s |
| cbr-daily-digest.test.ts | 4 | 4 | 0 | 31 s |
| cbr-delete-1512.test.ts | 2 | 2 | 0 | 30 s |
| chargeback-form-1412.test.ts | 1 | 1 | 0 | 30 s |
| complaint-type-master.test.ts | 6 | 6 | 0 | 32 s |
| complaint-uat-1512.test.ts | 8 | 8 | 0 | 31 s |
| complaint-uat-1612.test.ts | 4 | 4 | 0 | 30 s |
| dak-outward-uat-1612.test.ts | 3 | 3 | 0 | 30 s |
| dms-database-1612.test.ts | 6 | 6 | 0 | 31 s |
| ensure-defaults.test.ts | 6 | 6 | 0 | 27 s |
| eod-cbr-attach.test.ts | 5 | 5 | 0 | 30 s |
| eod-crm-uat-1612.test.ts | 5 | 5 | 0 | 30 s |
| finance-calc.test.ts | 12 | 12 | 0 | 6 s |
| finance-gst-engine.test.ts | 12 | 12 | 0 | 32 s |
| finance-overage-icici-1411.test.ts | 6 | 6 | 0 | 36 s |
| finance-payout.test.ts | 14 | 14 | 0 | 32 s |
| finance-registers.test.ts | 13 | 13 | 0 | 39 s |
| finance-spec.test.ts | 6 | 6 | 0 | 37 s |
| fix-round.test.ts | 4 | 4 | 0 | 31 s |
| franchise-dossier.test.ts | 5 | 5 | 0 | 31 s |
| franchise-forecast-rprolls-1412.test.ts | 5 | 5 | 0 | 31 s |
| franchise-profile-requests.test.ts | 8 | 8 | 0 | 31 s |
| franchise-search-transfers.test.ts | 3 | 3 | 0 | 31 s |
| franchise-uploads.test.ts | 6 | 6 | 0 | 30 s |
| gaps-hrms-push.test.ts | 4 | 4 | 0 | 24 s |
| gaps-network.test.ts | 4 | 4 | 0 | 31 s |
| gaps-ops.test.ts | 9 | 9 | 0 | 32 s |
| gaps-payout.test.ts | 8 | 8 | 0 | 31 s |
| gaps-security.test.ts | 6 | 6 | 0 | 25 s |
| hrms-expense-heads.test.ts | 6 | 6 | 0 | 30 s |
| integrations.test.ts | 19 | 19 | 0 | 7 s |
| kyc-doc-review-0812.test.ts | 3 | 3 | 0 | 30 s |
| legal-gaps.test.ts | 8 | 8 | 0 | 32 s |
| local-import.test.ts | 2 | 2 | 0 | 30 s |
| mail-link-filters.test.ts | 6 | 6 | 0 | 31 s |
| monthly-eod-1612.test.ts | 4 | 4 | 0 | 32 s |
| monthly-eod-ffm-sf.test.ts | 4 | 4 | 0 | 34 s |
| my-accounts.test.ts | 2 | 2 | 0 | 30 s |
| netreg.test.ts | 5 | 5 | 0 | 31 s |
| nontxn-penalty-1411.test.ts | 11 | 11 | 0 | 31 s |
| onboarding-kyc.test.ts | 6 | 6 | 0 | 31 s |
| onboarding-master-apps.test.ts | 6 | 6 | 0 | 30 s |
| operations-a-alf.test.ts | 8 | 8 | 0 | 31 s |
| operations-a-eod.test.ts | 9 | 9 | 0 | 32 s |
| operations-a.test.ts | 12 | 12 | 0 | 31 s |
| operations-b-cases.test.ts | 9 | 9 | 0 | 32 s |
| operations-b-data.test.ts | 10 | 10 | 0 | 33 s |
| operations-spec-gaps.test.ts | 15 | 15 | 0 | 33 s |
| ops-followups.test.ts | 11 | 11 | 0 | 31 s |
| opsdash-mis.test.ts | 16 | 16 | 0 | 31 s |
| payout-alert-reviews.test.ts | 3 | 3 | 0 | 23 s |
| pvc-compliance.test.ts | 12 | 12 | 0 | 37 s |
| rbac.test.ts | 11 | 11 | 0 | 31 s |
| realtime-gaps-0812.test.ts | 3 | 3 | 0 | 30 s |
| rprolls-hamp-1612.test.ts | 6 | 6 | 0 | 30 s |
| security-hardening-ops.test.ts | 20 | 20 | 0 | 32 s |
| security-hardening.test.ts | 25 | 25 | 0 | 25 s |
| settings-company.test.ts | 7 | 7 | 0 | 23 s |
| setup-config.test.ts | 12 | 12 | 0 | 32 s |
| site-closure-fnf.test.ts | 10 | 10 | 0 | 31 s |
| site-flow-e2e.test.ts | 11 | 11 | 0 | 43 s |
| site-meta.test.ts | 14 | 14 | 0 | 32 s |
| sites-installation-spec.test.ts | 18 | 18 | 0 | 32 s |
| small-items.test.ts | 11 | 11 | 0 | 32 s |
| storage-mongo.test.ts | 2 | 2 | 0 | 29 s |
| support-tickets.test.ts | 13 | 13 | 0 | 25 s |
| tasks-filters.test.ts | 8 | 8 | 0 | 30 s |
| tds-monthly-1412.test.ts | 3 | 3 | 0 | 31 s |
| txn-card-upi-1512.test.ts | 5 | 5 | 0 | 30 s |
| uat-0612-onboarding.test.ts | 5 | 5 | 0 | 31 s |
| wla-indent-1411.test.ts | 5 | 5 | 0 | 29 s |
| wla-upload-1512.test.ts | 1 | 1 | 0 | 30 s |
| workflow.test.ts | 11 | 11 | 0 | 31 s |
