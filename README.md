# Dexter India ERP — backend (Phase 1)

Node.js 24 · Express 5 · MongoDB (Mongoose 8, replica set for transactions) · TypeScript (tsx / tsc) · zod · pino · vitest.

The React frontend lives in `../frontend` (port 5310); this API runs on **port 4310** under `/api/v1`.

## Setup

```powershell
cd C:\free\dexter\backend
npm install
copy .env.example .env      # then set JWT_ACCESS_SECRET / OTP_PEPPER (32+ / 16+ chars)
```

## MongoDB (local dev replica set)

Transactions need a replica set, so the backend runs its **own** mongod on port **27081** with data in `backend/.data/db` (gitignored):

```powershell
npm run mongo:start     # scripts/start-mongo.ps1: starts mongod --replSet rs0 on 127.0.0.1:27081 and runs rs.initiate once
npm run mongo:stop      # clean shutdown
```

Options: `powershell -File scripts/start-mongo.ps1 -Port 27082 -Mongod "C:\path\to\mongod.exe"` (then update `MONGO_URI`).
Default `MONGO_URI=mongodb://127.0.0.1:27081/dexter_erp?replicaSet=rs0&directConnection=true`.

## Seed

```powershell
npm run seed            # wipes the dexter_erp database and seeds it (deterministic)
npm run seed -- --keep  # only adds what is missing
```

Seeds: security settings, 12 roles + module rights + Operations matrix (copied from the frontend), 38 email templates (incl. 10 `GENERIC_*`), escalation ladder, 14 employees, 11 users, devices, category masters, 1,284 franchises with the network hierarchy, 510 sites, 6 transfers, 2 exits.

Demo personas — password **`Dexter@2026`**, all pre-registered on device id **`demo-web-device`**:

| User | Email | Role |
|---|---|---|
| Paras Dubey | admin@dexterindia.com | Super Admin |
| Meera Iyer | meera.iyer@dexterindia.in | Admin |
| Arjun Sethi | arjun.sethi@dexterindia.in | Sub-Admin |
| Rohit Verma | rohit.verma@dexterindia.in | Project Head |
| Priya Nair | priya.nair@dexterindia.in | Finance Team |
| Kavita Rao | kavita.rao@dexterindia.in | Legal Team |
| Vikram Mehta | ops.lead@dexterindia.in | Operations Team |
| Deepak Joshi | deepak.joshi@dexterindia.in | MIS Team |
| Manoj Kumar | manoj.kumar@dexterindia.in | Field Officer / Team Leader (must change password) |
| Ranjeet Pal | ranjeetpal@gmail.com | Franchisee (FR-UP-00305) |
| Ajay Chauhan | ajay.chauhan@dexterindia.in | Engineer |

Mobile numbers work as the login identity too (e.g. `9876543210`).

## Demo data

`npm run seed` gives every collection its base rows; `npm run seed:demo` then drives the **real API** as the demo
personas so every module also has records in varied lifecycle states (drafts, returned for correction, rejected →
resubmitted, approved + locked + corrected, held / failed / re-released payouts, reopened complaints, soft deletes …).

Reseed from scratch (local dev DB only — `npm run seed` drops the database named in `MONGO_URI`):

```powershell
npm run mongo:start          # if mongod :27081 is not running
npm run seed                 # reset + base seed (deterministic)
npm run dev                  # API on :4310 in a separate terminal — (re)start it AFTER the reset: the dev GSP /
                             # e-sign providers keep in-memory state (issued IRNs) that clashes with re-created invoices
npm run seed:demo            # lifecycle states through the API (~15 min the first time, seconds on a re-run)
```

- `npm run seed -- --keep` back-fills an existing database: it only inserts what is missing and fills the plain demo
  fields (`src/seed/demoFields.ts`: franchise contacts, employee mobiles, PVC certificate / beneficiary cancelled-cheque
  files stored through the storage provider, end-state consistency fields) where they are still empty.
- `seed:demo` = `scripts/seed-demo-flows.ts` + one section per area in `scripts/demo/` (`operations.ts` CBR / Cash
  Loading / ALF / EOD / monthly EOD / forecasts / ops intel; `operations2.ts` transaction data / WLA / TDS / courier /
  FTD / chargebacks / complaints; `business.ts` legal / projects / installations / onboarding; `business2.ts` HRMS /
  tasks / broadcasts / mail / reports / privacy; `finance.ts` payout plans, mappings, beneficiaries, TL, batches, BM,
  finance registers, `/my/finance`; `platform.ts` transfers / exits / employee exit / site master changes / franchises /
  extra users / push tokens / notifications / alerts / email templates). `--list` prints the flow names, `--only
  ops,fin.batches` runs a subset, `--verbose` prints every request, `--base` targets another API.
- Personas sign in once (OTP from the dev echo, needs `EXPOSE_DEV_OTP=true`); tokens are cached in
  `.data/tmp/demo-tokens.json` so parallel / repeated runs share one session per persona.
- Free-text fields carry the tag **`DEMO`**. Each flow first looks for its DEMO record and continues from the state it
  is in, so re-running reports `DONE` instead of duplicating. The first run waits up to ~11 min once for the 10-minute
  disputes job (chargeback reminders, complaint escalation).
- Refuses `NODE_ENV=production` unless `--allow-prod`.
- Extra (non-persona) logins created by `seed:demo`: `demo.user1@dexterindia.in` … `demo.user4@dexterindia.in`
  (USR-012..015) — user1 Active with password `Demo#Pass2026!`, user2 Active after block → unblock (OTP restriction
  example), user3 left **Blocked**, user4 **Locked** after an MFA reset. Persona logins are never locked or blocked.
- Fields intentionally left empty in a healthy demo: `payout_rules` §21 values + `history` (pending client decisions,
  docs/api/finance.md), `payout_lines.providerPayoutId` (set only by a real RazorpayX payout), `siteId/atmId/frId` on
  `finance_salaries`, `finance_staff_expenses`, `finance_settlement_banks` and `siteId/atmId` on `finance_gst_mappings`
  (registers declared `site: 'none'`), `security_settings.allowOtpOnlyLogin` (unset = code defaults), and the transient
  `bank_webhook_events`, `captchas`, `loginchallenges` collections.
- `npx tsx --env-file=.env scripts/demo-coverage.ts` prints each collection's count and the
  schema fields never filled in any document.

## Run

```powershell
npm run dev        # tsx watch, reads .env
npm run build      # tsc → dist/
npm start          # node dist/src/server.js
```

Login from the command line (dev `.env` has `EXPOSE_DEV_OTP=true`, so the OTP is returned in the response and also logged by the console email provider):

```bash
curl -s localhost:4310/api/v1/health
curl -s -X POST localhost:4310/api/v1/auth/login -H "Content-Type: application/json" \
  -d '{"identity":"admin@dexterindia.com","password":"Dexter@2026","deviceId":"demo-web-device"}'
# → {"step":"mfa","challengeId":"…","otp":{"devOtp":"123456",…}}
curl -s -X POST localhost:4310/api/v1/auth/mfa/verify -H "Content-Type: application/json" \
  -d '{"challengeId":"…","code":"123456"}'
# → {"step":"done","accessToken":"…","refreshToken":"…",…}
```

A browser on a new device id goes through the new-device OTP step; field roles (Franchisee, Field Officer, Engineer) then wait for Admin approval (`POST /security/devices/:id/approve`).

## Test, typecheck, lint

```powershell
npm test           # vitest + supertest on mongodb-memory-server (replica set, MongoDB 7.0.24 binary, downloaded once)
npm run typecheck
npm run lint       # eslint + typecheck
```

## End-to-end smoke test (also the post-deploy smoke test)

`scripts/e2e-smoke.ts` drives a **running** API over HTTP with the seeded demo personas and checks the main business flows
end to end: CBR (Full Funding), Cash Loading (Self Funding, incl. funding separation), Routine EOD (docket + OTC),
complaints, Legal (LOI approve / reject), site installation (→ Site Master sync), payout (plan + manual batch → adjustment →
release → bank status with UTR), plus RBAC and security spot checks. Each step asserts the status code and key fields; the run
ends with a PASS / FAIL / SKIP table and exits **1 when any step fails**.

```powershell
npm run e2e -- --base http://localhost:4310/api/v1            # all flows
npx tsx scripts/e2e-smoke.ts --base http://localhost:4310/api/v1 --only cbr,payout
npm run e2e -- --list                                           # flow names: cbr cl eod complaint legal install payout rbac security
npm run e2e -- --base https://staging.example.com/api/v1 --tokens tokens.json   # no dev OTP echo: {"sa": "...", "fr": "...", ...}
```

- Sign-in uses password `Dexter@2026` on device `demo-web-device` and the OTP echoed by the API (`EXPOSE_DEV_OTP=true`);
  without the echo pass access tokens with `--tokens` (keys `sa admin crm ops finance legal ph fr eng`). Signing in ends
  that persona's other sessions. `--verbose` prints every request.
- **Data**: every record it creates is tagged `E2E-SMOKE <run id>` in its remarks / reason / title / name and nothing is
  deleted (the test payout plan is created with `effectiveFrom 2099-01-01` and deactivated at the end). It does move real
  data forward: one site's LOI approved and another's rejected, one site's installation approved (site becomes
  operational), a payout batch for a month that had none is released and credited. Run it on dev / staging.
- It **refuses to run with `NODE_ENV=production`** (`npm run e2e` reads `.env`) unless `--allow-prod` is given.
- Re-runnable: it picks free dates / sites / months each run (no live CBR / Cash Loading / EOD for that ATM + date, sites
  without an LOI or an installation, a month without a payout batch).
- The OTC generation steps are SKIPPED when the franchisee persona (FR-UP-00305) owns no CRM machine on a Full / Self
  Funding site — the OTC link is franchise-only, so the EOD is then created as a CRM exceptional web entry instead.

## Structure

```
src/
  config/       env.ts (zod-validated env), constants.ts (roles, actions, modules)
  db/           connection, transaction.ts (withTransaction / sess() / afterCommit), counter.ts (business ids)
  lib/          errors, logger (pino), request context (AsyncLocalStorage), validate (zod), pagination, diff, crypto
  middleware/   context (request id), auth (JWT + live session + idle), rbac (requireRight / requireMasterAccess / scopeFilter …), audit, error, metrics
  providers/    email (console / SMTP / SES), sms (console / MSG91 / Twilio), storage (local / S3), ocr (dev / Textract),
                bankpayout (NEFT file / RazorpayX), gsp (dev / HTTP) — env-selected, dev is the default (docs/INTEGRATIONS.md)
  modules/<name>/{model,service,routes,schemas}.ts
      auth, security, rbac, audit, users, employees, franchises, sites, categories, transfers, workflow, files, me
  jobs/         escalation cron + idle-session sweep (node-cron)
  seed/         frontendData.ts (1:1 ports of the frontend generators), index.ts (seedAll)
  app.ts        express app, server.ts  entry point
scripts/        seed.ts, start-mongo.ps1, init-replset.mjs, stop-mongo.ps1, backup-mongo.{sh,ps1}, restore-mongo.{sh,ps1}
tests/          globalSetup (in-memory replica set), helpers, auth / rbac / workflow suites
docs/           API.md (every endpoint + role requirement), ROADMAP.md (phases 2–5, open decisions),
                INTEGRATIONS.md (real providers: what the client provides, env, cost), DEPLOYMENT.md (hosting, TLS, backups, go-live)
deploy/         nginx configs (compose + host / certbot)
Dockerfile, docker-compose.yml, .github/workflows/backend-ci.yml
```

Health / ops: `GET /api/v1/health` (liveness), `GET /api/v1/health/ready` (DB ping), `GET /metrics` (Prometheus, needs `METRICS_TOKEN`).

## Notes

- Error shape everywhere: `{ "error": { "code", "message", "details" } }`.
- All values in the security policy are stored in the `security_settings` document and editable via `PATCH /api/v1/security/settings`.
- Never point `MONGO_URI` at a shared / production database when running `npm run seed` — it drops the target database.
