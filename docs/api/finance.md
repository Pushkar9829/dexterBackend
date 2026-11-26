# Phase 4 — Payout Management + Finance API

Base: `/api/v1` (authenticated). Mounted by `src/modules/phases/finance.ts`.

| Prefix | Who | Guard |
|---|---|---|
| `/payout/*` | Payout spec §18: Super Admin, Admin, Sub-Admin, Finance Team, MIS (view only) | role list **and** global action right. Makers: SA / Admin / Sub-Admin / Finance. Checkers (approve **and** reject): SA / Admin / Finance (Approve right — Finance Team has no global *Reject* right). |
| `/payout/self/payouts` | Franchisee only | own franchise (`scopeFilter`), released / paid lines only |
| `/finance/*` | module rights **Finance** (`requireRight('Finance', …)`); Franchisee blocked | View / Create / Edit; approve = Finance *Approve*; reject = Finance *Approve* or *Reject* |

Every money / status change runs in `withTransaction`, writes an entity audit entry, and status changes fire workflow events (`module: 'Finance'`, templates `FIN_SUBMIT / FIN_APPROVE / FIN_REJECT`). Maker-checker everywhere: the creator / submitter (and, for finance registers, the corrector) can never approve or reject.

## Money and rounding

* All amounts are **integer paise**. Per-transaction plan rates are **integer paise per transaction** (frontend ₹ decimal × 100, e.g. ₹0.50 → `50`).
* Percentages (TDS, GST, shares) may have 2 decimals; applied as basis points with BigInt maths and rounded **half-up (away from zero) to the paisa** (`pctOf`).
* Totals are sums of already-rounded line amounts; nothing is re-rounded.
* CSV amounts are parsed from strings without floats (`"1,23,456.70"` → `12345670`); more than 2 decimals is rejected.
* GST: intra-state CGST and SGST = `pctOf(basic, rate/2)` each; inter-state IGST = `pctOf(basic, rate)`; invoice = basic + taxes + roundOff (±99 paise).
* BM margin is returned in basis points (`marginBps`, half-up).

## Payout calculation (provisional — Finance sign-off pending, spec §5.2)

```
slab      = txn slab containing cash + postCash (below the first slab → first; above the last → last)
gross     = (cash+postCash)×FR cash rate + (nonCash+postNonCash)×FR non-cash rate + deposit×FR deposit-slab rate
netFr     = gross − fixedFee − iciciSr − ntPenalty − alf − recovery + negativeFixedFee + waiver
withoutTds= netFr − additionalRecovery + credit
tds       = withoutTds > 0 ? pctOf(withoutTds, taxPct) : 0          (taxPct must be in rules.tdsRates)
net       = withoutTds − tds;   mfRevenue / tlBase use the MF / TL rates of the same slabs
BM line   = BM P&L: gross = received payout, net = received − expenses, no TDS
```
Incentives and Rental / MG slabs are validated and stored on the plan but **not applied** (the frontend engine doesn't apply them either — pending Finance).

**Plan resolution** (`GET /payout/plans/resolve?atmId&month`): an Active *Franchisee* plan mapping overlapping the month (exact mapped version) → else the longest-standing Franchise Model plan in force that month (earliest first-activation `effectiveFrom` of the code, then code), using that code's latest version in force in the month. Superseded versions keep resolving for their own historical months.

## §21 open finance rules — `GET|PATCH /payout/rules`

One document; `null` = **pending client decision**. `GET` returns `pendingDecisions[]` with the provisional behaviour; `PATCH` (checker roles) records a history entry with from/to per field.

| Rule | Read by | While pending |
|---|---|---|
| varianceTolerance (paise) | reconciliation | 0 — any paisa difference is a variance |
| tdsRates | every line (allowed TDS/GST %) | seeded `[0,1,2,5,10,18]` |
| tlEligibleProfitBasis | TL calc | Σ MF revenue of the TL sites, flagged PROVISIONAL |
| tlShareType + tlSharePct / tlShareFixed | TL calc for rules with value 0 | such rules stay "Rule pending Finance approval" |
| rentAlreadyDeducted | BM P&L | rent skipped only when the BM payout has rentDeductedAtSource > 0 |
| expenseAccounting | BM P&L | billed amounts (Cash → paid amounts) |
| expenseApprovalLimit | BM expenses | every expense needs checker approval (≤ limit → auto-approved) |
| negativeProfitTreatment | release | lines with net ≤ 0 go On Hold |
| others (mfShareRule, bmOwnership, superMfBmShare, partnerShareBasis, staffExpenseMode, tlAllocation) | stored for sign-off | — |

## Payout endpoints (`/payout`)

**Overview / audit**: `GET /overview?month` (totals, pending approvals, pending §21 count, rule-based insights: no plan, negative net, held payments, >50 % swings) · `GET /audit?ref` (audit entries of `Payout*` entities, newest first — every payout action writes one: `PayoutBatch`, `PayoutLine`, `PayoutPlan`, `PayoutPlanMapping`, `PayoutBeneficiary`, `PayoutTlRule`, `PayoutTlShare`, `PayoutBmSite`, `PayoutBmPayout`, `PayoutBmExpense`, `PayoutSiteCategory`, `PayoutRules`).

**Plans** — wizard payload = steps 1–4 (details + investment, txn / deposit slabs, incentives + rental/MG, validity + TDS).
`GET /plans` (latest per code; `allVersions=true`) · `POST /plans/validate` (step-wise issues, no save) · `POST /plans` (Draft v1; code auto `PLN######`) · `GET /plans/:code` (versions) · `POST /plans/:code/versions` (next Draft cloned from latest; must start after the active version) · `GET|PATCH|DELETE /plans/:code/v/:version` (Draft only) · `POST …/submit` · `POST …/approve` (checker; older Active version → Inactive, `effectiveTo` = day before, `supersededBy`) · `POST …/reject` (back to Draft) · `POST …/deactivate` · `POST …/reactivate {reason}` (maker; Inactive and not superseded, no newer / other Active version — `SUPERSEDED`, `NEWER_VERSION`, `PENDING_EXISTS`) → `POST …/reactivate/approve {note?}` (checker, maker-checker: Active again, `effectiveTo` cleared; a **new active period** starts today — `activePeriods[]` keeps the history, so months between the deactivation and the re-activation never resolve to this version) / `…/reactivate/reject {reason}` · `POST …/preview` (calc with given txn / deductions).
Validation: unique name, category must be an active category of the vertical, BM plans MF-only, ranges with no gaps / overlaps / only last open-ended, rates 0–1,000,000 paise, **at least one non-zero Franchise rate**, flat-rate = single row, incentive rules, waiver rows ₹0, guarantee series required, TDS 0–30 %.

**Plan mappings**: `GET /plan-mappings` · `POST /plan-mappings` (`atmIds[]` individual / bulk / rule-based; each site checked — Site Master, vertical, category, hierarchy beneficiary, one plan per site + beneficiary + period; returns `created[]` and `skipped[{atmId, reason}]`) · `POST /plan-mappings/:id/approve|reject` (approval re-checks plan Active + overlaps).

**Beneficiary accounts**: `GET /beneficiaries` · `GET /beneficiaries/registered?frId&atmId` · `POST /beneficiaries` (`draft: true` saves a **Draft**; beneficiary validated: Franchise tier per type / Team Leader id; PAN / IFSC / account regex; duplicate account across beneficiaries refused; doc file id validated) · `PATCH /beneficiaries/:id` (Draft only) · `POST /beneficiaries/:id/submit` (Draft → Pending; duplicate / open-request checks repeated) · `POST /beneficiaries/:id/approve` (KYC flag; supersedes the previous Active account; neither maker nor submitter) · `…/reject`.

**Team Leader**: `GET /tl/team-leaders` · `GET|POST /tl/rules` (`draft: true` → **Draft**) · `PATCH /tl/rules/:id` (not when Approved; a Draft stays Draft) · `POST /tl/rules/:id/submit` (Draft → Pending) · `POST /tl/rules/:id/approve|reject` (no site in two approved overlapping rules; BM sites refused) · `GET /tl/calculation?month&batchId` (preview) · `POST /tl/calculation` (one Pending share per TL, approved shares locked) · `GET /tl/shares` · `POST /tl/shares/:id/approve|reject` · `POST /tl/shares/:id/payment` (Paid needs UTR). Source batch: the given one, else the month's approved Franchise batch (Auto > File > Manual).

**Monthly batches** (`/batches`): statuses `Draft → Uploaded|Validated → Pending Approval → Approved → Released → Completed`, plus `On Hold`, `Rejected`.
* `GET /batches` · `POST /batches` `{name, month, type: Manual Payout|File-Based Payout|Auto Reconciliation, vertical}` (Auto computes immediately) · `GET /batches/:id` · `GET /batches/:id/lines`
* `POST /batches/:id/upload` `{fileName, csv | xlsxBase64 | rows[]}` · `POST /batches/:id/upload-file` multipart `file` (`.csv`, `.xlsx` — first worksheet, row 1 = headers — or `.json` array of rows; ≤ `UPLOAD_MAX_MB`; unreadable workbook → `FILE_UNREADABLE`) — headers as the frontend template (`ATM ID, Cash, Non Cash, Post Cash, Post Non Cash, Deposit, <deduction labels>, TDS/GST %, Acc No, PAN, Remarks`; amounts in rupees). Issues: **Unmapped Site** (row rejected), **Duplicate** (later rows rejected, first flagged), **Data Pending** (counts missing, kept + flagged), **Invalid Value**. Same file (sha256) on another live batch → 409 `DUPLICATE_FILE`. Re-upload replaces lines. Approval is blocked while rejected rows exist.
* `PUT /batches/:id/lines` (manual upsert per ATM; unmapped site / unapproved tax rate refused) · `DELETE /batches/:id/lines/:lineId`
* `POST /batches/:id/recalculate` (Auto only): `txnForMonth(month)` → `financial` = cash, `nonFinancial` = non-cash; post-cash / deposit / deductions / TDS % from the month's file batch, else manual batch; ATMs only in file / manual sources are added; BM vertical = one line per approved BM site from the P&L. `txnForMonth` failures are logged and treated as no data.
* `GET /batches/:id/reconciliation` — manual vs file vs auto per ATM: Matched, Variance Found (beyond tolerance), PDF Only, Excel Only, Account Mismatch, Duplicate, Unmapped Site, Account Pending, Data Pending (highest priority shown). `POST /batches/:id/resolutions` `{atmId, accepted: Auto|Manual|File-Based|Custom, amount?, reason}` (Manual / File copies that source's inputs onto the auto line; Custom sets the net).
* `POST /batches/:id/resolutions/:atmId/reopen {reason}` (unapproved batch) — the resolution moves to `reopenedResolutions[]`; a line changed by a Manual / File-Based / Custom resolution is recomputed from the auto inputs (`recomputed: true`).
* `POST …/submit` · `POST …/approve` (checker; not the maker / submitter; lines > 0; no rejected file rows; **no unresolved critical reconciliation rows** for Auto) · `POST …/reject` · `POST …/hold` · `POST …/unhold`
* Line-level hold before release: `POST /batches/:id/lines/:lineId/hold {reason}` (maker; not Released lines — `LINE_IN_FLIGHT`) → line `On Hold` with `manualHold`; the release skips it (counted in `held`). `POST …/lines/:lineId/unhold {note?}` (checker, not the user who held it) → Ready.
* `POST /batches/:id/lines/:lineId/adjustments` `{after, reason, kind}` — controlled correction after approval (adjustment / reversal entries; refused while a line is with the bank or paid). The entry is **Pending** (not counted, the line is not released while it is pending; one pending entry per line — `PENDING_EXISTS`); `after` ≥ 0 (never a negative net). `POST …/adjustments/:adjId/decision {decision: Approved|Rejected, remark?}` — checker ≠ requester (`MAKER_CHECKER`); |delta| above `PAYOUT_ADJ_ADMIN_THRESHOLD_PAISE` (default ₹50,000) needs Super Admin / Admin (`ADMIN_APPROVAL_REQUIRED`); refused if the line changed since the request (`STALE_ADJUSTMENT`); reject needs a remark.
* `POST /batches/:id/release` `{paymentMode, debitAccount, valueDate}` — segregation of duties: never by the batch maker / submitter, nor by a user who requested an adjustment on a line being released (`MAKER_CHECKER`). Releasable lines (Ready / Failed / On Hold) with net > 0 and a **verified** account (Franchise: active KYC'd beneficiary account, ATM-specific first, else the **approved** Site Master payout mapping — a pending mapping change is never used; BM: MF / Super MF account) go to the bank-payout provider as one NEFT/RTGS/IMPS file; others go On Hold with a reason. `GET /batches/:id/releases/:releaseId/file` returns the CSV.
* `POST /batches/:id/bank-status/sync` (poll provider) · `POST /batches/:id/bank-status` `{results:[{ref: lineId, status: Credited|Failed|Pending, utr, reason}]}` (manual entry by a payout approver, e.g. from a bank statement). Credited → `utrStatus Reconciled` + UTR (a UTR is mandatory — `INVALID_UTR`); all lines reconciled → **Completed**. Manual rules: a credited line can never be marked Failed (`LINE_CREDITED`); a manual Failed needs a `reason` and is **not re-released** until a second user confirms it — `POST /batches/:id/lines/:lineId/failure/confirm {reason}` (≠ the user who entered it) — or the provider reports the failure (`failSource: Provider|Manual|Confirmed`). The bank / provider itself posts to the signed webhook `POST /api/v1/webhooks/bank-payout` (no session; HMAC-SHA256 — see docs/INTEGRATIONS.md). Each release of a line is a new `attempt` (line `attempt`, `attempts[{attempt, releaseRef, providerPayoutId}]`); RazorpayX `reference_id = <lineId>:<attempt>`. Provider statuses (sync / webhook) for an older attempt or another provider payout id are ignored (`ignored` count); webhook deliveries are de-duplicated by event id (`X-Razorpay-Event-Id` / `X-Bank-Event-Id`, else a hash of the signed body; kept 30 days) → `{duplicate: true}`.
* `GET /batches/:id/export.csv` · `GET /history?atmId&frId&fromMonth&toMonth&paidOnly`

**Business Model** (`/bm`): `GET|POST /bm/categories`, `PATCH /bm/categories/:code` (both verticals) · `GET|POST /bm/sites` (site must be `siteType BM`; owner MF and/or Super MF — never a Franchisee), `POST /bm/sites/:code/approve|reject|status` · `PATCH /bm/sites/:code {category?, mfId?, superMfId?, effectiveFrom?, effectiveTo?, agreementFileId?, reason}` (approved sites; proposes `pendingChange`) → `POST /bm/sites/:code/changes/approve|reject` (checker, maker-checker): approval snapshots the old mapping into `versions[]` and bumps `version` · `GET /bm/payouts`, `PUT /bm/payouts` (received = gross − rent at source − other deductions; one per ATM + month) · `GET|POST /bm/expenses` (head must be applicable to the category; bill file id validated; duplicate invoice per ATM refused), `POST /bm/expenses/:id/approve|reject|payments` (no overpayment) · `GET /bm/pnl?month&atmId` (net = received − Σ heads; status Profitable / Loss Making / Break-even / Incomplete (mandatory head missing) / Reconciliation Pending).

## Finance registers (`/finance/<module>`)

Shared lifecycle (`src/modules/finance/engine.ts`): `Draft → submit → Submitted → approve → Approved (locked)`; `reject → Rejected → edit → Draft`; `POST /:id/correct {reason, changes}` on an Approved record snapshots it into `versions[]`, bumps `version`, re-opens it as Draft (re-approval by someone other than the corrector). Server-computed fields are refused on input (`COMPUTED_FIELD`). Uniqueness is checked among non-rejected records. Site references (`atmId` / `siteId`) are validated against the Site Master and fill `siteId / atmId / frId`.

Routes per module: `GET /` (q, status, atmId, siteId, frId, module filters; returns `counts` per status) · `GET /:id` · `POST /` (`submit: true` to submit at once) · `PATCH /:id` · `DELETE /:id` (never-submitted drafts) · `POST /:id/submit|approve|reject|correct` · `GET /:id/versions`. Plus `GET /finance/summary`.

| Module key | Site | Server-side | On approval |
|---|---|---|---|
| `gst-mappings` | none (`franchiseId`) | GSTIN ↔ state code ↔ PAN check; name from franchise | must be `Verified` (registered) |
| `gst-invoices` | required | auto-fill from approved GST mapping; CGST/SGST/IGST, invoice, deductions, net; unique GSTIN + FY + invoice no | **IRN via GSP** (`ext.irn`, ack, QR); failure → 422 and rollback; correction cancels the IRN |
| `clf` | required | unique UTR | — |
| `security-deposits` | required | receipt no; cash > ₹2 lakh refused | `sdStatus = Verified`; `POST /:id/refund`, `POST /:id/dispute` (new versions) |
| `settlement-banks` | none | unique account + IFSC | — |
| `settlement-mappings` | required | ICICI needs PAN | — |
| `account-openings` | required | account no + IFSC once created | only when Account Created + KYC Verified; status Active |
| `ac-change-requests` | required | existing particulars from Site Master; documents required | settlement → Site `setAccount` (pending Master Data approval), payout → Site `setPayout` |
| `payout-accounts` | required | — | Site `setPayout`; status Active |
| `salaries` | none (`empId`) | gross, deductions, net; one per employee + FY + month | — |
| `staff-expenses` | none (`empId`) | approved ≤ bill (default bill); reimbursement = approved − deduction | bill file required |
| `tds-compliance` | required | TDS = pctOf(withdrawal, rate) (frontend rule; 194N thresholds to confirm) | — |

## Franchise self-service finance (`/my/finance/*`, Franchisee only)

`GET /my/finance/summary` (status counts per register) · `GET /my/finance/:kind` (`status`, `atmId`) · `GET /my/finance/:kind/:id` · `POST /my/finance/:kind` with `kind` = `gst-invoices` | `clf` | `security-deposits` | `ac-change-requests`. Records are created through the same finance module (`create` + `submit: true`) → **Submitted** with the franchise user as maker; workflow Submit fires; Finance approves through `/finance/<kind>/:id/approve` as usual. Accepted fields: GST invoice — fYear, month, gstNumber?, invoiceNumber, invoiceDate, basicAmount, gstRatePct, interState, roundOff, remark, invoiceFileId (invoice / payment status forced to Pending, deductions 0); CLF — all payment fields; SD — payment + bank fields (receipt no. / SD status server-side); A/C change — mobile, email, request date, settlement / payout new particulars, documentFileIds (existing particulars come from the Site Master). Site must belong to the caller (404), attachments must be the caller's own uploads (`UNKNOWN_FILE`).

## Providers

* `src/providers/bankpayout.ts` — `BankPayoutProvider { submit(req) → NEFT CSV file + providerRef; status(ref, lineIds) }`; `DevBankPayout` credits every valid-IFSC item on the first poll with deterministic UTRs (`failRefs` for tests). `setBankPayout()` to swap.
* `src/providers/gsp.ts` — `GspProvider { generateIrn, cancelIrn }`; `DevGsp` validates GSTINs / totals and returns a deterministic 64-hex IRN. Buyer GSTIN = `DEXTER_GSTIN` env (default `09AAACD4321H1ZQ`, placeholder). `setGsp()` to swap.

## Seed (`seed()` — deterministic, skipped when already present)

Rules document, 5 site categories, 3 plans (PLN000658 Inactive / PLN000721 Active / PLN000836 Draft), beneficiary accounts for the owners of the first 60 operational franchise sites, 4 batches (Aug-26 auto released; Sep-26 file / manual / auto) with lines, 5 TL rules (value awaiting Finance), BM sites / payouts / expenses for Aug–Sep 2026, and 3–8 records per finance register. Additive demo blocks (idempotent, also run with `--keep`): `seedDemoFranchisePayout` — Active KYC'd account `BEN-0305` + Completed batch `BAT-FR305-JUL26` (July 2026, one paid line per FR-UP-00305 site, so `/payout/self/payouts` shows data; July is used by no other batch so it never feeds another month's reconciliation); `seedAcChangeRequests` — `ACR-0001` (Submitted by Ranjeet Pal) and `ACR-0002` (Approved).

## Not done / open

* XLSX / PDF parsing of payout files — the API takes CSV text or JSON rows (the client converts).
* Bank callback has no signature verification yet (Phase 5 with the real bank API); it is a checker-only endpoint.
* Incentives, Rental / MG guarantees and MF / Super MF plan payouts are stored, not paid (formula pending Finance).
* Settlement account mapping approval does not write the Site Master (A/C change requests and payout accounts do).
* BM cash forecast / ALF forecast screens (`pages/payout/business/AlfForecast`, `BmCashForecast`) are not built here.
