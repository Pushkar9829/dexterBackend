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
