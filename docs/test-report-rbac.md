# RBAC test report — branch `super-admin-rbac` (phase 6, 2026-12-17)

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
