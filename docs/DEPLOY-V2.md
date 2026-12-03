# Deploying the v2 console

v2 means two branches that are deployed **together**:
- `dexterBackend` branch `v2`: the API.
- `dexterFrontEnd` branch `v2`: the new console, in folder `v2/`.

The live pair stays untouched until you switch: `dexter-erp` + the v1 frontend.
See also [DEPLOYMENT.md](./DEPLOYMENT.md).

## 1. Backend (Render or the server you use)

- **Deploy from:** branch `v2`, not `dexter-erp`. The simplest safe route is a second Render service. You can also switch the existing one once v2 is approved.
- **Database:** use the same MongoDB.
  - The v2 backend only adds collections.
  - At startup it inserts missing defaults: the `TASK_ESCALATION_MANUAL` email template and the "Complaint Resolution" SLA rules. It never overwrites or deletes them.
  - Take a backup first anyway.
- **v1 still works:** the v1 app keeps working against this API. Old requests without the new fields are still accepted.

### Environment settings to set or check

| Setting | Value | Why |
|---|---|---|
| `PORTAL_URL` | the v2 site URL, e.g. `https://<v2-site>` | Activation links are built as `PORTAL_URL/activate/<token>`. Only v2 has that page. |
| `CORS_ORIGINS` | add the v2 site URL; keep the v1 URL and `https://localhost` (Android app) | The browser calls are allowed only from listed sites. |
| `EMAIL_PROVIDER` | `ses` (recommended) or `smtp` | With `console`, nothing is sent: activation, complaint and escalation emails are logged as "not sent". |
| `EMAIL_FROM` | a verified sender, e.g. `no-reply@<your-domain>` | Must be verified in SES. |
| `SES_REGION` / `AWS_REGION` | e.g. `ap-south-1` | Only with `ses`. Also needs AWS credentials with `ses:SendEmail`. |
| `SMS_PROVIDER` | `msg91` (recommended for India, DLT) or `twilio` | With `console`, no SMS goes out. |
| `MSG91_AUTH_KEY`, `MSG91_SENDER_ID`, `MSG91_TEMPLATE_IDS` | from the MSG91 account | Templates must be DLT-approved, including `NETREG_ACTIVATION`. |
| `ALLOW_DEV_PROVIDERS` | `false` once real providers are set | In production, `console` providers are refused unless this is `true`. |
| `EXPOSE_DEV_OTP` | `false` | Never show sign-in codes on a real site. |

Nothing else changes from the current live settings.

## 2. Frontend (Vercel)

- Create a **new Vercel project** from `dexterFrontEnd`:
  - Production branch: `v2`.
  - **Root Directory: `v2`.**
  - The repo root is the v1 app. Without this setting, Vercel builds v1.
- **The build needs the v1 code from the repo root:** v2 imports it through `../src`. Install dependencies at the root and in `v2/`. A typical install command:

  ```
  cd .. && npm ci && cd v2 && npm ci
  ```

- **Build:** `npm run build`. **Output:** `dist`.
- **Environment:**
  - `VITE_API_URL`: the API base, e.g. `https://<api-host>/api/v1`.
  - `VITE_CLASSIC_URL`: the v1 site URL, for screens that open the current app.
- **SPA rewrite:** send every path to `/index.html`, so `/activate/<token>` and deep links work. Copy the rewrite from the root `vercel.json`.

## 3. After deploying

1. Sign in as Super Admin and set the real **company settings** (Settings › Company).
2. Create a **second Super Admin**, so access doesn't depend on one person.
3. Check the **SLA rules** (Setup › SLA rules › Complaint Resolution). The defaults are 24/48/72/120 hours.
4. **Test sending:**
   - generate an activation link and use Send via Email / SMS. It should say "sent", not "not sent".
   - send a complaint email from a record.
5. Open an activation link from start to finish on the v2 site.

## Decisions taken (3 Dec 2026)

- Payout data stays limited to Super Admin, Admin, Sub-Admin, Finance and MIS. Operations and Engineer see the forecast pages without payout figures; this is intended.
- The Android franchise app is unchanged. It keeps using the v1 `/mobile` screens and the live API.
