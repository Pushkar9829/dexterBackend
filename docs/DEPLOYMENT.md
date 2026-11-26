# Deployment & operations

Target: one Node 24 API process (Express, port 4310, prefix `/api/v1`) + MongoDB **replica set** (transactions are used) + the React build served as static files, behind nginx with TLS. Provider keys: `docs/INTEGRATIONS.md`. Every variable: `.env.example` (validated at start-up by `src/config/env.ts`).

## 1. Choose a topology

| | Option A — AWS EC2 / Lightsail + Atlas (recommended) | Option B — Render + Atlas | Option C — single box with Docker Compose |
|---|---|---|---|
| API | Node 24 under systemd (or the Docker image) on EC2 `t3.small` / Lightsail 2 GB, Mumbai | Render Web Service from the Dockerfile | `docker compose up` (`api` + `mongo` + `mongo-init` + optional `nginx`) |
| Database | MongoDB Atlas M10+ in `ap-south-1` (replica set, PITR backups) | MongoDB Atlas | Mongo 7 single-node replica set in a volume (no HA — staging / small installs only) |
| Files | S3 (`STORAGE_PROVIDER=s3`) | S3 (Render disks are per-instance) | volume `uploads` or S3 |
| TLS | nginx + certbot on the box | Render-managed | host nginx + certbot in front of the compose stack |
| Background jobs | in-process (`JOBS_ENABLED=true`) | same — run **one** instance, or set `JOBS_ENABLED=false` on all but one | same |

Run exactly one API instance with `JOBS_ENABLED=true` (crons: escalations, chargeback reminders, complaint SLA, idle sessions, mail / broadcast / reports schedules, audit retention). Extra instances behind a load balancer must set `JOBS_ENABLED=false`.

## 2. Environments: staging vs production

| | Staging | Production |
|---|---|---|
| Domain | `erp-staging.<client-domain>` | `erp.<client-domain>` |
| Database | separate Atlas cluster or database (`dexter_erp_staging`) — never shared with production | `dexter_erp` |
| `NODE_ENV` | `production` (same hardening as prod) | `production` |
| Providers | real providers in **sandbox / test** mode (SES sandbox, RazorpayX test mode, GSP sandbox), `S3_PREFIX=staging` | live keys |
| Data | seeded demo data or an anonymised copy | migrated client data |
| Secrets | own `JWT_ACCESS_SECRET`, `OTP_PEPPER`, `BANK_WEBHOOK_SECRET`, `METRICS_TOKEN` | different values |

Production start-up is refused when `EXPOSE_DEV_OTP=true`, the secrets are sample values (`change-me…`), `OTP_PEPPER` is shorter than 32 characters or equals `JWT_ACCESS_SECRET`, a selected provider lacks its keys, or a real bank provider has no webhook secret.

Generate secrets: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` (one per variable, per environment). Store them in the host's environment file with `chmod 600` (or AWS SSM Parameter Store / Secrets Manager), never in git.

## 3. MongoDB Atlas

1. Create a project and an **M10 (or larger) dedicated cluster in AWS Mumbai (`ap-south-1`)** — M0/M2/M5 shared tiers lack continuous backups. Enable **Continuous Cloud Backup** (point-in-time restore).
2. Database users: `dexter-app` (readWrite on `dexter_erp`) and `dexter-backup` (backup / read). Strong generated passwords.
3. Network access: allow only the API server's Elastic IP (or use VPC peering / PrivateLink). Never `0.0.0.0/0` in production.
4. `MONGO_URI=mongodb+srv://dexter-app:<password>@<cluster>.mongodb.net/dexter_erp?retryWrites=true&w=majority` (Atlas clusters are replica sets — transactions work).

## 4. Option A — EC2 / Lightsail step by step

```bash
# Ubuntu 24.04, t3.small (2 GB) or Lightsail 2 GB, ap-south-1; Elastic IP attached; security group: 22 (your IP only), 80, 443
sudo apt update && sudo apt -y upgrade
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt -y install nodejs nginx certbot python3-certbot-nginx
sudo useradd --system --create-home --home-dir /opt/dexter dexter
sudo -u dexter git clone <backend repo> /opt/dexter/backend          # or copy a release artefact
cd /opt/dexter/backend && sudo -u dexter npm ci && sudo -u dexter npm run build && sudo -u dexter npm prune --omit=dev
sudo install -m 600 -o dexter /dev/null /opt/dexter/backend/.env      # fill in from .env.example (production values)
```

IAM: attach an instance role with the SES / S3 / Textract permissions from `INTEGRATIONS.md` — no AWS keys in `.env`.

systemd unit `/etc/systemd/system/dexter-api.service`:

```ini
[Unit]
Description=Dexter ERP API
After=network-online.target
[Service]
User=dexter
WorkingDirectory=/opt/dexter/backend
ExecStart=/usr/bin/node --env-file=/opt/dexter/backend/.env dist/src/server.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/opt/dexter/backend/.data
[Install]
WantedBy=multi-user.target
```

`sudo systemctl daemon-reload && sudo systemctl enable --now dexter-api && curl -s localhost:4310/api/v1/health/ready`

Alternatively run the Docker image: `docker build -t dexter-erp-api . && docker run -d --restart unless-stopped --env-file .env -p 127.0.0.1:4310:4310 dexter-erp-api`.

### Frontend build

```bash
cd ../frontend && npm ci
VITE_API_URL=https://erp.<client-domain>/api/v1 npm run build   # confirm the expected value in frontend/src/lib/api.ts
sudo mkdir -p /var/www/dexter && sudo rsync -a --delete dist/ /var/www/dexter/
```

### Domain + TLS (nginx + certbot)

1. DNS: `A erp.<client-domain> → <Elastic IP>` (Route 53 or the registrar).
2. `sudo cp deploy/nginx/dexter-host.conf.example /etc/nginx/sites-available/dexter`, replace `erp.example.com`, `sudo ln -s /etc/nginx/sites-available/dexter /etc/nginx/sites-enabled/`, remove the default site.
3. First certificate: temporarily comment out the 443 server block, `sudo nginx -t && sudo systemctl reload nginx`, then `sudo certbot --nginx -d erp.<client-domain>`; restore the 443 block. Renewal is automatic (`systemctl list-timers | grep certbot`; test with `sudo certbot renew --dry-run`).
4. API env: `TRUST_PROXY=true`, `CORS_ORIGINS=https://erp.<client-domain>`, `PORTAL_URL=https://erp.<client-domain>` (links in emails).

nginx serves the SPA (`try_files … /index.html`), proxies `/api/` to `127.0.0.1:4310`, blocks `/metrics`, sets HSTS and security headers and allows 12 MB uploads (`UPLOAD_MAX_MB=10`).

## 5. Option B — Render

- New **Web Service** → Docker → this backend folder; health check path `/api/v1/health/ready`; instance with ≥ 1 GB RAM; region Singapore (closest to India).
- Environment: everything from `.env.example` (production values), `TRUST_PROXY=true`, `STORAGE_PROVIDER=s3` (Render disks are not shared and are lost on redeploy without a persistent disk), AWS access keys for an IAM user limited to the bucket / SES / Textract (no instance roles on Render).
- Atlas network access: Render's outbound IPs (listed in the service settings) — or a static outbound IP add-on.
- Frontend: Render **Static Site** with build command `npm ci && npm run build`, publish dir `dist`, env `VITE_API_URL=https://<api-host>/api/v1`, rewrite `/* → /index.html`. Custom domains + TLS are managed by Render.
- Free instances sleep — use a paid instance for production (cron jobs must keep running).

## 6. Option C — Docker Compose (single box)

```bash
cp .env.example .env.docker      # production values; MONGO_URI is set by compose unless you point it at Atlas
docker compose --env-file .env.docker up -d --build          # mongo (rs0) + mongo-init + api on :4310
(cd ../frontend && VITE_API_URL=http://<host>/api/v1 npm run build)
docker compose --env-file .env.docker --profile web up -d    # + nginx on :80 serving ../frontend/dist, proxying /api
docker compose ps && curl -s localhost:4310/api/v1/health/ready
```

MongoDB is not published on the host. The API port is published on **127.0.0.1 only** (`API_BIND`, default `127.0.0.1`): clients reach it through the nginx profile or a host reverse proxy. With a proxy in front set `TRUST_PROXY=true`; never combine `TRUST_PROXY=true` with a publicly published 4310 (clients could forge `X-Forwarded-For` and dodge the per-IP limits). `TRUST_PROXY` defaults to `false`. Put host nginx + certbot (section 4) in front of port 80 for TLS, or terminate TLS at an AWS load balancer.

### Security notes (review fixes, 2026-11)

- **Users**: only Super Admin / Admin edit admin accounts, roles, employee links, franchise, MFA method and sign-in contacts; a contact change ends the user's sessions, raises a High alert and notifies the old email / mobile. Watch `Contact change` and `Payout account change` alerts.
- **Payout money paths** are dual-controlled end to end: payout account mapping (maker-checker), adjustments (Pending → different approver; large ones Admin), release (≠ maker / submitter / adjuster), manual bank failures (second user before re-release), provider callbacks bound to the current attempt, webhook event de-duplication.
- **Files** are authorised by their owning module; new ids are random. Existing files uploaded without `entity` / `purpose` and never referenced by a binding module are readable only by the uploader and security admins — re-tag them (`entity` on `stored_files`) during migration if other teams need them.
- **Spreadsheet safety**: CSV exports and the NEFT file neutralise formula prefixes; XLSX uploads are inflated under a 50 MB / 50k rows / 50 sheets cap before parsing.
- **Auth**: OTP attempts are counted atomically, per-identity rate limits apply, lockouts are temporary with back-off, forgot / reset / login do not reveal whether an account exists or is locked, refresh rotation is atomic.

## 7. Health, logs, monitoring

| Endpoint | Purpose |
|---|---|
| `GET /api/v1/health` | liveness: process up, connection state (Docker `HEALTHCHECK` uses it) |
| `GET /api/v1/health/ready` | readiness: real DB ping with latency; 503 when the DB is unreachable — use for load balancers / uptime monitors |
| `GET /metrics` | Prometheus text (request counts by method / status, latency histogram, in-flight, RSS, heap, CPU, event-loop p99, Mongo up). Enabled only when `METRICS_TOKEN` is set; send `Authorization: Bearer <token>`. Not exposed through nginx. |

- **Logs**: structured JSON (pino) on stdout with request id (`X-Request-Id`, also echoed to clients); secrets / tokens are redacted. systemd → `journalctl -u dexter-api -f`; Docker → `docker logs`. Ship to CloudWatch Logs (CloudWatch agent) or Better Stack / Grafana Loki; keep ≥ 90 days.
- **Uptime**: an external monitor (UptimeRobot / Better Stack / Route 53 health check) on `https://erp.<domain>/api/v1/health/ready` every 1 min, alert by email + SMS.
- **Metrics**: Prometheus / Grafana Agent scraping `http://127.0.0.1:4310/metrics` with the token, or CloudWatch agent. Suggested alerts: 5xx rate > 1 % for 5 min, p95 latency > 2 s, `mongodb_connected == 0`, RSS > 80 % of RAM, disk > 80 %.
- **Atlas**: enable alerts for replication lag, connections, disk, and backup failures.
- **Audit trail**: immutable `auditlogs` collection; the retention job (`AUDIT_RETENTION_CRON`, 02:30 IST) moves entries older than the policy (`auditRetentionDays`, default 2555 days ≈ 7 years, or `AUDIT_RETENTION_DAYS`) into `audit_logs_archive` before removing them. For SIEM export, read both collections.

## 8. Backups & restore

- **Atlas**: continuous backup + daily snapshots (retain ≥ 30 days; monthly snapshots ≥ 12 months). This is the primary backup.
- **Logical dumps** (second copy, also for self-hosted Mongo): `scripts/backup-mongo.sh` (Linux) / `scripts/backup-mongo.ps1` (Windows) — `mongodump --archive --gzip` + SHA-256 file, retention (`RETENTION_DAYS`, default 14), optional copy to S3 (`BACKUP_S3_URI`, bucket with SSE + lifecycle to Glacier). Needs MongoDB Database Tools. Cron: `15 2 * * * cd /opt/dexter/backend && MONGO_URI=… ./scripts/backup-mongo.sh -d /var/backups/dexter -s s3://<bucket>/db >> /var/log/dexter-backup.log 2>&1`. Use the read-only `dexter-backup` user.
- **Restore**: `scripts/restore-mongo.sh <archive> [--drop] [--to-db name]` / `restore-mongo.ps1 -Archive … [-Drop] [-ToDb name]` — verifies the checksum, asks for confirmation (`--yes` / `-Yes` for automation).
- **Files**: S3 versioning + lifecycle (or back up the `uploads` volume / `UPLOAD_DIR` with the dumps).
- **Restore drill** (monthly, and before go-live): restore the latest archive into `dexter_erp_restore_test` on staging (`--to-db`), start a staging API against it, log in, open a few records, then drop the test database. Record the time taken (RTO) and the backup age (RPO) against the security policy values.

## 9. Updates / rollback

1. Deploy to staging first; run `npm test` in CI (`.github/workflows/backend-ci.yml`: install → typecheck → lint → test → build → docker build).
2. Take an on-demand Atlas snapshot (or run the backup script) before a production deploy.
3. EC2: `git pull && npm ci && npm run build && npm prune --omit=dev && sudo systemctl restart dexter-api`; watch `journalctl` and `/health/ready`. Docker: build a tagged image, `docker compose up -d api`.
4. Rollback: previous git tag / image tag; restore the snapshot only if a release changed data irreversibly.

## 10. Go-live checklist

**Infrastructure & security**
- [ ] Production Atlas cluster (M10+, Mumbai), continuous backup on, IP access list = API server only, separate staging database.
- [ ] `.env` from `.env.example` with production values; secrets unique per environment; file mode 600; `NODE_ENV=production`; `EXPOSE_DEV_OTP=false`.
- [ ] `PORTAL_URL`, `CORS_ORIGINS` = the public HTTPS origin; `TRUST_PROXY=true` only behind nginx / a load balancer **and** with port 4310 not reachable directly (default `false`; Docker binds it to 127.0.0.1).
- [ ] `CAPTCHA_PROVIDER=turnstile` (or `recaptcha`) with `CAPTCHA_SITE_KEY` / `CAPTCHA_SECRET_KEY` — the default `dev` arithmetic CAPTCHA is a development placeholder only.
- [ ] Rate limits reviewed: `AUTH_RATE_LIMIT_MAX` (per IP) and `AUTH_IDENTITY_RATE_LIMIT_MAX` (per account, default 10 per window). Lockout: `lockoutMinutes` (default 30, doubles per consecutive lockout up to 24 h; existing databases keep their stored value — set it via `PATCH /security/settings`).
- [ ] `PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE` (adjustments needing an Admin approver) and `CBR_DAILY_LOCK_DAYS` agreed with Finance / Operations.
- [ ] Real `EMAIL_PROVIDER` (smtp/ses) and `SMS_PROVIDER` (msg91/twilio) — production refuses `console` unless `ALLOW_DEV_PROVIDERS=true` (closed pilot only). The API also refuses http:// or `*` in `CORS_ORIGINS`.
- [ ] TLS certificate issued and auto-renewal tested; HTTP → HTTPS redirect; HSTS on.
- [ ] Security group: 22 restricted to admin IPs (or SSM Session Manager only), 80/443 open, 4310 closed to the internet.
- [ ] Security policy values decided by the client and set via `PATCH /security/settings` (password length / expiry / history, lockout, OTP limits, idle timeout, token lifetimes, second-system behaviour, audit retention, backup frequency, RPO / RTO) — see ROADMAP "Open client decisions".
- [ ] Demo personas / seed passwords not present in production (`npm run seed` is refused under `NODE_ENV=production`; production starts from migrated data); Super Admin accounts created for named people with MFA.

**Integrations** (each switched on and smoke-tested on staging first — `INTEGRATIONS.md`)
- [ ] Email: SES out of sandbox, domain DKIM / SPF / DMARC verified, test mail received.
- [ ] SMS / WhatsApp: DLT header + templates approved, `MSG91_TEMPLATE_IDS` mapped, OTP and reminder SMS received.
- [ ] S3 bucket private + encrypted, existing uploads migrated, presigned link works.
- [ ] OCR (optional), RazorpayX (test mode end-to-end, webhook signature verified), GSP sandbox IRN — or explicitly left on the dev / manual modes with Finance's agreement (NEFT file upload to the bank portal).
- [ ] `BANK_WEBHOOK_SECRET`, `METRICS_TOKEN` set; uptime monitor + alerts live; log shipping configured.

**Data migration from Excel**
- [ ] Freeze date agreed; the client delivers the final Excel masters (franchises & hierarchy, Site Master with ATM ids / accounts / payout mappings, employees & users, category masters, beneficiary accounts, payout plans, open chargebacks / complaints / legal documents, opening balances: security deposits, CLF, pending payouts).
- [ ] Mapping sheet per file: Excel column → API field, value normalisation (dates `YYYY-MM-DD`, amounts in rupees → paise, IFSC / PAN / mobile formats, status vocabularies), duplicate rules (unique ATM id, franchise id, account + IFSC).
- [ ] Import through the API / service layer (validation, maker-checker, audit trail) rather than raw inserts — CSV / XLSX import endpoints exist for transaction data, payout files and chargebacks; masters are loaded with a one-off script calling the services, run first on staging.
- [ ] Reconciliation report after each load: record counts per entity, totals (investment, deposits, monthly payout net), sample of 20 records per entity checked by the client against Excel, rejected rows returned to the client to fix.
- [ ] Documents (agreements, KYC, cheques): upload to S3 with the file register entries; spot-check downloads.
- [ ] Final delta load at cut-over; Excel files archived read-only.

**UAT & cut-over**
- [ ] UAT on staging with migrated data, per role (Super Admin, Admin, Sub-Admin, Finance, Legal, Operations, MIS, Field Officer, Franchisee, Engineer): login + MFA + device approval, Site Master, transfers / exits, CBR / cash loading, EOD, disputes & chargebacks (incl. reminders), complaints & SLA escalation, payout batch → approval → release → bank status, finance registers, reports; sign-off sheet per module with defects tracked to closure.
- [ ] Performance check with production-sized data (list screens, payout calculation for all sites, report exports).
- [ ] Backup restore drill done and timed.
- [ ] Training done; support contacts and escalation path agreed; hyper-care window (2–4 weeks) scheduled.
- [ ] Go / no-go meeting; DNS switched; first-day monitoring (errors, emails / SMS delivered, jobs running — check `email_log`, `tasks`, logs for `background jobs started`).
