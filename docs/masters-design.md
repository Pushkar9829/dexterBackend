# Dynamic masters: design and wiring guide

Branch `dynamic-masters` (step 1, 2026-12-17). Source inventory: `docs/dropdown-inventory.md` (570 fields, classes A/B/C/R).

Goal: every dropdown reads an admin-editable list (a "master"), seeded with today's values. Values the code branches on stay as **locked codes**: the admin can rename the label and reorder them, but cannot deactivate them or change the stored value.

Step 1 (this commit) builds the foundation and converts ONE module end to end (Site Closure reasons). Every other field is wired by later steps, section by section, using the checklist at the end of this file.

---

## 1. Model

Masters live in the existing `categories` collection (`src/modules/categories/model.ts`). Each row is one option.

| Field | Meaning |
|---|---|
| `key` | Master key. It must be registered in `MASTER_DEFS`; the old 15-key enum is gone. |
| `code` | Row id inside the key: unique, upper-case, never changes. The API addresses rows by code. |
| `value` | **The string records store.** Fixed after creation. Seeded rows hold today's exact string. |
| `name` | The **label** users see. The admin can rename it. |
| `locked` | Reserved value: it cannot be deactivated and its value never changes. |
| `sort` | Display order, ascending. |
| `meta` | Behaviour flags read by code, for example `{ dispatch: true }`, `{ legacy: true }` (back-filled), `icon` / `hint`, `hideOnForm` (§6.1) or a per-list tag such as `lists` (§6.1). |
| `category` | Parent option (dependent lists, for example a district's state). |
| `active` | Soft on/off. Rows are **never hard-deleted**. |
| `seeded` | `true` = inserted by the registry seed. |

Rows created before the registry have no `value`. For them, records store `name`, or `code` for `siteTypes`, `settlementTypes` and `tisCreatedBy` (registry `legacy.valueField`). `rowValue()` in `src/lib/masters.ts` resolves this. The first rename through `/masters` or `/categories` writes `value` (the old name) before changing the label, so existing records keep matching.

### Why `value` and not `code`

`code` was already upper-cased and limited to 20 characters (`BNK-0001`). Records store strings like `Policy Circular` or `Hand Delivery`. Changing the code semantics would have broken existing rows. `value` therefore holds the stored string exactly, and `code` stays an internal id.

## 2. Registry: `src/modules/masters/registry.ts`

`MASTER_DEFS` is built from `LEGACY` (the 15 old Category keys), `DAK` (`couriers` and `dakDocumentTypes`) and one file per section in `src/modules/masters/defs/*.ts`. The `MasterDef` type, in `src/modules/masters/types.ts`, has these fields:

| Field | Meaning |
|---|---|
| `key`, `title`, `section`, `module`, `description` | Identity, plus grouping on the admin screen (section → module). |
| `seed` | Today's values, exactly as today's code constants have them (FE and BE merged, de-duplicated, order kept). A string, or `{ value, label?, locked?, parent?, meta? }`. |
| `codesLocked` | Class C list: fixed codes. Labels can be renamed and values reordered; nothing can be added or deactivated. |
| `lockedCodes` | Reserved values inside an editable list (class B\*), such as `Other`, `Hand Delivery` or `Random audit`. |
| `allowInlineAdd` | Users may add a value from the form ("+ Add"). |
| `parentKey` | Dependent list. |
| `usage` | `[{ collection, field }]`: where records store the value. Drives "used by N records" and the back-fill. |
| `legacy` | A pre-registry Category key: `valueField` and the auto code prefix. |
| `fields` | Inventory references: the form fields that should read this master. |
| `tags` | Shared master: `{ field, title, options }`. Each value carries `meta[field]` = the form lists it is offered on; forms read one list with a filter (§6.1). |

Counts: **267 keys**, of which 113 are editable and 154 are fixed (`codesLocked`). 15 are pre-existing Category keys. The full table is in §9 (step 1 counts; the finishing step added `rpMachineTypes` and `kycEntityTypes`, see §6.1).

The registry throws at import time on a duplicate or malformed key.

### Adding a new master later

1. Add a def to the right `defs/<section>.ts`.
2. Deploy. The seed inserts its values once at the next start.

No migration is needed.

## 3. Seeding: `src/modules/masters/seed.ts` (insert-only)

The seed follows the `SetupSeedMark` pattern, with one marker per key: `master:<key>` in `setup_seed_marks`.

It runs:
- from `ensureDefaults()`, on API startup and in the demo seed;
- lazily, on the first read of a key whose marker is missing.

When a key has no marker:
1. The seed values are inserted. Values already present (same stored value and parent) are skipped. `sort` is set to 10, 20, …
2. `couriers` and `dakDocumentTypes` copy the values users added on the outward form (`dak_master_values`).
3. **Back-fill:** for editable keys with `usage` sources, distinct strings already stored in records that are not in the list are inserted as **inactive** rows with `meta.legacy = true`. The admin sees them as "from old records" and can activate them. The back-fill takes at most 300 values per source. Fixed lists are not back-filled.
4. The marker is written.

After that the key is never seeded again. Deactivated, renamed or deleted rows are never touched or re-inserted, and existing rows are never modified.

**`seedRev` top-up.** Bumping a def's `seedRev` gives it a new marker (`master:<key>@<rev>`), so the seed runs once more: values new to the seed are inserted (insert-only), and an existing row of a seed value gets the seed `meta` keys it does **not** have yet (for example `hideOnForm` added later). A meta key already on the row, set by the admin even to `false`, is never overwritten. Labels, order and active flags of existing rows are untouched.

## 4. Server helpers: `src/lib/masters.ts`

```ts
masterOptions(key, { filter? })  // all rows (active + inactive) as { value, label, code, active, locked, sort, parent, meta }; cached 60 s
masterValues(key, { filter? })   // active stored values, in order — use in /meta endpoints instead of a const
matchesFilter(option, filter)    // per-list filter of a shared master: meta[field] is / contains value; untagged = every list
zMaster(key, max = 120)     // zod: trimmed non-empty string (throws at import for an unknown key)
assertMaster(key, value, { allowStored, field, filter })  // returns the canonical value or throws 400 MASTER_VALUE
assertMasterList(key, values, opts)               // same for arrays
masterUsage(key, value)     // { total, sources[] } over the def's usage sources
invalidateMasters(key?)     // called by every write (masters + categories + dak façade)
```

`assertMaster` follows these rules:
- An empty value passes. Requiredness is the zod schema's job.
- An **active** value passes. A case-only difference is accepted, and the stored spelling is returned.
- A **locked** value always passes.
- The record's **unchanged stored value** (`allowStored`) passes even when it has been deactivated. On edit, pass the record's current value.
- With `filter`, a value tagged for other lists only fails (`400 MASTER_VALUE`, details carry `list`); the unchanged stored value still passes.
- `meta.hideOnForm` is **not** checked on the server: a hidden value stays active and valid (the system may still write it, e.g. 'Chargeback Raised' for Self Funding cases).
- Anything else fails with `400 MASTER_VALUE`, and the error details name the field.

## 5. API: `/api/v1/masters`

Source: `src/modules/masters/routes.ts`. Rights come from the access catalogue key `system.categories`, which now has the actions View, Create and Edit, the paths `/setup/masters` and `/master-data/categories`, and the legacy rule of full Master Data access. The Super Admin can grant it per role or user.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/masters?keys=a,b&summary=1&all=1` | any signed-in user (web and mobile) | Registry plus options. `summary` returns counts only. `all` includes inactive rows, for editors only (View). |
| GET | `/masters/:key?all=1` | any signed-in user | One key, with `canEdit`. |
| GET | `/masters/:key/export.csv` | View | Columns: value, label, parent, description, active, locked, sort. |
| GET | `/masters/:key/:code/usage` | View | "Used by N records". |
| POST | `/masters/:key` `{ label, value?, parent?, description?, meta? }` | Create | `409 MASTER_FIXED` on a fixed list, `409 DUPLICATE` on a duplicate value. |
| POST | `/masters/:key/import` `{ rows: [...] }` | Create | Insert-only. Existing values are skipped. |
| PATCH | `/masters/:key/:code` `{ label?, description?, parent?, sort?, active?, meta? }` | Edit | `409 MASTER_LOCKED` when deactivating a reserved value. The stored value cannot be sent (the body is strict). |
| POST | `/masters/:key/reorder` `{ codes: [...] }` | Edit | The listed codes come first, in that order. |

Every write is audit-logged (entity `Category`) and clears the cache.

The old `/categories` routes still work for the Categories editor. They follow the same rules: no add on fixed lists, no deactivating locked values, and the value is pinned before a rename.

The dak routes `/courier/meta`, `/courier/masters/:kind` and `POST /courier/masters` are now a **façade** over `couriers` and `dakDocumentTypes`, so the ComboAdd "+ Add" keeps working with Postal / Courier rights.

## 6. Client

| Piece | File | Use |
|---|---|---|
| Hook | `dd-fe/v2/src/lib/masters.ts` → `useMasterOptions(key, { current, fallback, parent })` | Returns `{ options: [{ value, label, inactive? }], loading, info }`. One app-wide cache; keys requested in the same tick are fetched in one `GET /masters?keys=…`; a write reloads the key everywhere (`refreshMasters`). Mock mode returns the fallback. Also `useMaster`, `useMasterLabel` (value → label for tables) and the write helpers. |
| Select | `dd-fe/v2/src/lib/MasterSelect.tsx` → `<MasterSelect masterKey value onChange current? fallback? parent? allowAdd? />` | Wraps ds `Select`. Shows the current inactive value marked "(inactive)". With `allowAdd`, a master with `allowInlineAdd`, and a user with Masters Create rights, it shows "+ Add". |
| Admin screen | `dd-fe/v2/src/modules/setup/config/Masters.tsx` at `/setup/masters` (System Configuration › Masters; also a Setup tile and a Master Data overview tile) | Lists are grouped by section and module, with search and active/total counts. Per key: add, rename the label, reorder (▲▼), activate / deactivate (usage count shown before deactivating), CSV import / export, lock icons. Read-only without rights. The 15 Category keys open the existing Categories editor (vendor details, plan SD amounts, location CSV). `/master-data/categories` redirects here. |
| Mobile | `v2/src/mobile` | Uses the same hook: `import { useMasterOptions } from '~/lib/masters'`. |

### 6.1 Per-list filter, hide-on-form flag (finishing step, 2026-12-17)

- **Per-list filter.** One master can serve several form lists. The def declares `tags: { field, title, options }`; each value carries `meta[field]` (an array of list ids). `useMasterOptions(key, { filter: { field, value } })` / `<MasterSelect filter>` / server `masterOptions(key, { filter })` and `assertMaster(..., { filter })` keep the values of that list. **A value without the tag applies to every list**, so a value the admin adds shows everywhere until it is tagged; `MasterSelect`'s "+ Add" tags the new value with the list it was added from. The Masters screen shows a column with the def's `tags.title` and an Edit (checkboxes) per value.
- **`meta.hideOnForm`.** A value flagged hidden is not offered for **new** entries: `useMasterOptions` leaves it out unless `includeHidden: true` (list filters and read-only views pass it). The record's stored value (`current`) is always kept, with its label (not "(inactive)", because it is still active). The Masters screen has "Hide on forms" / "Show on forms" per active value and a "Hidden on forms" badge. Fallback objects may carry `meta` too, so mock mode behaves the same.
- **Wired in this step:**

| Item | Master | FE | BE |
|---|---|---|---|
| Finance document types | `financeDocTypes` (`tags.field = 'lists'`: vendorKyc, settlementWla, settlementAxisIcici, acChange, accountOpening, payoutAccount, beneficiary — already seeded as `meta.lists`, no seed change) | finance `registers.tsx` field `docList` on every `files` field with `docTypes` (`docTypes` = offline fallback); `RecordForm.tsx` Upload + KYC table (both layouts) + DocumentTable labels; `payouts/AccountRecord.tsx` beneficiary document type | `finance/shared.ts` `requireDocTypes(fileIds, list, storedIds)` (purpose of each **newly attached** file must be in the register's list; kept files and uploads without a purpose pass) in settlement mappings (WLA / Axis-ICICI), account openings, A/C change requests, payout account mappings; `assertKycDocTypes` for settlement vendor KYC rows (vendorKyc list, stored row types kept on edit) |
| CRA agencies | `craAgencies` (legacy key) seedRev 2: rows **value = code** CMS / SIS / Writer / Brinks / Other, **label** = CMS Info Systems / SIS Prosegur / Writer Safeguard / Brinks India / Other; CMS reserved (forecast default); usage `cash_forecasts.craFeasibility`. Rows the admin added earlier keep storing their name. | `BmCashForecast.tsx` (select + table label), mobile `SfForecast.tsx` | `forecast/routes.ts` `zMaster('craAgencies').default('CMS')`; `forecast/service.ts` `assertMaster` on create / edit (`allowStored`); `/forecast/meta` `cra` = active values + `craOptions` {value,label} |
| RP roll / SF machine types | new `rpMachineTypes` (codesLocked NCR / CRM / Perto, usage `rp_rolls.machineType`) | `RpRollsEntry.tsx`, `RpRollsList.tsx` (filter, edit modal, table label), `cash/CashOverview.tsx` SF checklist filter + add row | unchanged and strict (`z.enum(RP_MACHINE_TYPES)`, mongoose enum, `siteMachine()`) |
| Hide on form | `legalOtherCategories` seedRev 2: `hideOnForm` on Bank Mandate, Power of Attorney, Board Resolution, Legal Notice, MF Agreement, SMF Agreement; `cbNatureOfIncident` seedRev 2: `hideOnForm` on Chargeback Raised | `OtherForm.tsx` (hard-coded filter removed), `OtherList.tsx` filter `includeHidden`; `CbForm.tsx` FFM nature list (fallback carries the flag) | none (values stay valid) |
| KYC entity type | new `kycEntityTypes` (editable; seed = Kyc.tsx list Proprietorship, Individual, Partnership, Private Limited, LLP, Public Limited, HUF, Firm, Other; `meta.lists` review / upload, upload = KycUpload.tsx's five); `franchiseEntityTypes` unchanged | `Kyc.tsx` details modal (review list), `KycUpload.tsx` (upload list) | `onboarding/service.ts` `openKycCase` + `updateKycReview` `assertMaster('kycEntityTypes')` (stored value kept on edit) |
| Master form › Franchise category | `applicationCategories` seedRev 2: `meta.forms` — Franchise ['wizard'], Master / Super Master ['wizard', 'masterForm'] (a per-list tag, not hideOnForm, because the wizard header still offers Franchise) | `wizard/masterSteps.tsx` `SelectF master="applicationCategories" masterFilter={{ field: 'forms', value: 'masterForm' }}`; `wizard/fields.tsx` `SelectF` / `useMasterField` take `masterFilter` | none (form is free) |

Not changed: mobile `chargeback/EvidenceForm.tsx` keeps its own `!== SF_NATURE_OF_INCIDENT` filter (same result; mobile screens are owned by another work stream) — it can drop it for the default hideOnForm behaviour later. The wizard header category select (`ApplicationWizard.tsx:417`) still hard-codes its three options.

## 7. WIRING GUIDE (per field, mechanical)

Find the field in the checklist (§10). It gives the master key and the BE change. Then do the following.

### 7.1 Frontend

1. Replace the hard-coded const in the select with the hook:
   ```tsx
   // before
   <Select value={f.purpose} onChange={…}>{ALF_PURPOSES.map((p) => <option key={p}>{p}</option>)}</Select>
   // after
   <MasterSelect masterKey="alfPurposes" value={f.purpose} onChange={(v) => set('purpose', v)} current={record?.purpose} fallback={ALF_PURPOSES} />
   // or, for custom controls (radio pills, chips, datalists):
   const { options } = useMasterOptions('alfPurposes', { current: record?.purpose, fallback: ALF_PURPOSES })
   ```
2. Pass `current` = the value **stored on the record** (edit forms), so a deactivated value stays visible and saveable.
3. Keep the old const only as `fallback` (mock mode / offline). Do not delete it until step 5 of the rollout.
4. Tables and read-only views that show the value: `const label = useMasterLabel('alfPurposes')`, then render `label(row.purpose)`.
5. List-page filters read the same key: `useMasterOptions(key).options`. Inactive values do not need to appear in filters.
6. **Fixed lists (codesLocked).** The value is still the code. Only the label shown comes from the master. Keep code comparisons (`=== 'Other'`) as they are.
7. Mobile: the same hook. Use `useMasterOptions` with the mobile picker component.

### 7.2 Backend

1. **zod.** Replace `z.enum(CONST)` with `zMaster('key')`, and `z.enum(CONST).optional()` with `zMaster('key').optional()`. Arrays: `z.array(zMaster('key'))`.
2. **Mongoose.** Remove `enum: CONST` from the schema path and keep `type: String`.
3. **Service.** After loading the record (edit) or before creating it, call:
   ```ts
   b.purpose = (await assertMaster('alfPurposes', b.purpose, { field: 'purpose' }))!                                   // create
   if (patch.purpose !== undefined) patch.purpose = await assertMaster('alfPurposes', patch.purpose, { allowStored: rec.purpose, field: 'purpose' }) // edit
   ```
   Other places that check membership must change too, for example `CONST.includes(x)` in a service (EOD: `eod/service.ts:509,512`). Use `(await masterValues(key)).includes(x)`, or `assertMaster`.
4. **`/meta` endpoints** that serve the const: `await masterValues('key')`, plus `{ value, label }` options if the FE shows labels.
5. **Free-string fields** (BE change "none"): only the FE changes. Adding `assertMaster` is optional but recommended for new writes.
6. **Fixed lists (codesLocked).** Keep `z.enum` and the mongoose enum. Nothing changes on the BE.
7. Keep the TypeScript union types only for fixed lists.

### 7.3 Tests (per converted field, vitest per file, see `tests/masters-foundation.test.ts` › worked example)

- A new value added through `POST /masters/:key` is accepted on create.
- An inactive value is rejected on create (`400 MASTER_VALUE`).
- An unchanged stored inactive value is accepted on edit, and changing to another inactive value is rejected.
- A locked value still works, and the logic that depends on it is unchanged.
- Existing tests of the module still pass (`/meta` now returns master values in master order).

### 7.4 Worked example: Site Closure reasons (done in step 1)

| Where | Change |
|---|---|
| `closure/routes.ts` | `reason: zMaster('closureReasons')`, create and patch. |
| `closure/service.ts` `initiateClosure` | `b.reason = await assertMaster('closureReasons', b.reason)` |
| `closure/service.ts` `updateClosure` | `assertMaster(..., { allowStored: c.reason })` |
| `closure/service.ts` `closureMeta()` | Now async. `reasons` = active master values, plus `reasonOptions` ({ value, label }). |
| Unchanged | `CLOSURE_REASONS` stays as the seed. 'Other' is a locked value; its "describe the reason" rule is unchanged. |
| FE | No change needed yet: the closure form reads `/site-closures/meta`. A later step can switch it to `MasterSelect` to show renamed labels. |

## 8. Decisions and open points

- **Store.** The `categories` collection is reused, with no new collection. Keys are code-side (registry). Moving the registry into a collection later is possible, but not needed now.
- **Rights.** Writes need `system.categories` Create or Edit (legacy rule: full Master Data access, that is Super Admin / Admin / Project Head as today). There is no Delete action, because values are never deleted. Inline adds for ordinary users exist only through the dak façade (Postal / Courier rights). For `MasterSelect allowAdd`, the user needs Masters Create.
- **Existing 15 keys.** These have no registry seed: their rows come from the demo seed and from admin uploads. The inventory's "seed additions" for them (for example `projectTypes` + WLA Franchise Model, and the union of bank lists) are left to the wiring step, as insert-only additions to the def `seed`. One exception: `projectTypes` declares a usage source (`sites.projectType`), so on a database without its marker it back-fills stored values as inactive rows. Fixed keys such as `siteTypes` are never back-filled.
- **Duplicates seeded on purpose.** Values that differ but are both stored today are seeded as separate values: `Semi-Urban`/`Semi Urban`, `Own`/`Owned`, `Single`/`Unmarried`, `Legal`/`Legal & Governance`/`Legal & Compliance`, and `Cancel Cheque`/`Cancelled Cheque`. A later clean-up can deactivate one spelling. Old records stay valid.
- **Reserved values** were found by grep of code comparisons and defaults. Each def's `lockedCodes` holds them. Notables:
  - Couriers Hand Delivery / By Hand
  - closure `Other`
  - EOD `Random audit` / `Other operational requirement / dispute`
  - `Hamp Updated`
  - `Legal Notice`
  - PVC `OTHER`
  - `ALF outstanding`
  - `Other Document`
  - departments Operations / Administration / Verification / Support / Finance
  - payment modes NEFT / UPI
  - broadcast defaults
- **Label-matched keys.** Push topics, broadcast departments and states are matched on the stored string. Renaming a **label** is safe, because the value never changes.
- **Not seeded / skipped:**
  - Yes/No toggles, record lookups (R), Identity / Privacy lists
  - numeric level pickers
  - the legacy `modules/franchiseApp` shell
  - complaint type master (already dynamic in setupcfg)
- **Inventory corrections** found while extracting:
  - `noticeType` has no mongoose enum (zod only).
  - `legalCourierDirections` and `chequeDocTypes` contain reserved values.
  - EOD checks `includes()` in `eod/service.ts:509,512` beyond the zod enum.
  - `finance/self.ts:51-80` repeats the CLF/SD enums.
  - `LOCATIONS` has 10 states, not 11.
  - The other-document categories include values no longer offered on the form (they are seeded active; consider deactivating them in the wiring step).
- **Mobile-only lists** go to the keys `mobileKycDocTypes` and `mobileUploadCategories`, instead of §14's `kycDocTypes` and `franchiseUploadCategories`. Both pairs exist; the wiring step should pick one per field and deactivate the other's duplicates if needed.
- **Possible overlap keys** to review in wiring:
  - `pvcTypes` vs `pvcPersonTypes` (same codes, different labels)
  - `verificationStatuses` vs `portalLoginStatuses` / `territoryMappingStatuses`
  - mail queue departments currently map to `departments` (a separate `mailDepartments` key may be cleaner)

## 9. Master keys (generated from MASTER_DEFS)

Kind: *editable* = admin adds / renames / reorders / deactivates; *fixed (labels only)* = codesLocked. Reserved = locked values (cannot be deactivated). Usage sources power "used by N records" and the back-fill.

### Communication Hub (23)

| Key | Title | Module | Kind | Seeded values | Reserved | Usage sources |
|---|---|---|---|---|---|---|
| `broadcastApprovalLevels` | Broadcast approval levels | Broadcast | editable | 3 |  | broadcasts.approvalLevel |
| `broadcastChannels` | Broadcast channels | Broadcast | fixed (labels only) | 6 | all | broadcasts.channels |
| `broadcastLanguages` | Broadcast languages | Broadcast | editable | 4 | English | broadcasts.language |
| `broadcastPriorities` | Broadcast priorities | Broadcast | fixed (labels only) | 4 | all | broadcasts.priority |
| `broadcastPublishTypes` | Broadcast publish modes | Broadcast | fixed (labels only) | 2 | all | broadcasts.publishType |
| `broadcastStatuses` | Broadcast statuses | Broadcast | fixed (labels only) | 8 | all | broadcasts.status |
| `broadcastTypes` | Broadcast types | Broadcast | editable | 8 | Announcement | broadcasts.type |
| `mailPriorities` | Mail priorities | Mail | fixed (labels only) | 4 | all | mail_messages.priority |
| `mailStatuses` | Mail statuses | Mail | fixed (labels only) | 3 | all | mail_messages.status |
| `couriers` | Courier providers | Postal & Courier | editable + inline add | 9 | Hand Delivery, By Hand | dak_outward.courierCompany, dak_inward.courierCompany |
| `dakBranches` | Dak branches / hubs | Postal & Courier | editable | 6 |  | dak_inward.branch, dak_outward.branch |
| `dakChequeLinkTypes` | Dak cheque link types | Postal & Courier | fixed (labels only) | 3 | all | dak_cheques.linkType |
| `dakDeliveryStatuses` | Dak delivery statuses | Postal & Courier | fixed (labels only) | 4 | all | dak_outward.deliveryStatus |
| `dakDepartments` | Dak departments | Postal & Courier | editable | 12 |  | dak_inward.department, dak_outward.department |
| `dakDocumentCategories` | Dak inward document categories | Postal & Courier | editable | 10 |  | dak_inward.documentType |
| `dakDocumentTypes` | Dak document types | Postal & Courier | editable + inline add | 15 | Other Commercial Document | dak_outward.document.type |
| `dakEnvelopeTypes` | Dak envelope types | Postal & Courier | editable | 6 |  | dak_inward.envelope.type |
| `dakInwardStatuses` | Dak inward statuses | Postal & Courier | fixed (labels only) | 5 | all | dak_inward.status |
| `dakModes` | Dak courier / postal modes | Postal & Courier | fixed (labels only) | 5 | all | dak_inward.mode |
| `dakPaidByKinds` | Dak charges paid by | Postal & Courier | fixed (labels only) | 3 | all | dak_outward.paidBy.kind |
| `dakRacks` | Dak racks / storage locations | Postal & Courier | editable | 8 |  | dak_inward.rack |
| `dakTags` | Dak tags | Postal & Courier | editable + inline add | 12 |  | dak_inward.tags |
| `pushAudiences` | Push notification audiences | Push notifications | editable | 5 | All Active Users (System-wide) | push_campaigns.audience |

### Franchise Network (40)

| Key | Title | Module | Kind | Seeded values | Reserved | Usage sources |
|---|---|---|---|---|---|---|
| `apnaAppSharedStatuses` | Apna App Shared Statuses | Apna App | fixed (labels only) | 2 | all | apna_app_registrations.sharedStatus |
| `applicantTypes` | Applicant Types (Master form) | Application wizard | fixed (labels only) | 8 | all | onboarding_applications.form.applicantType, franchises.dossier.applicantType |
| `applicationCategories` | Application Categories | Application wizard | fixed (labels only) | 3 | all | onboarding_applications.type, onboarding_applications.form.franchiseCategory |
| `applicationFinalDecisions` | Committee Decisions | Application wizard | fixed (labels only) | 4 | all | onboarding_applications.form.finalDecision |
| `applicationReconciliationStatuses` | Fee Reconciliation Statuses | Application wizard | fixed (labels only) | 4 | all | onboarding_applications.form.paymentVerificationStatus |
| `applicationSourcedByTypes` | Site Sourced-by Types | Application wizard | fixed (labels only) | 2 | all | onboarding_applications.form.sourcedByType |
| `applicationSources` | Application Sources | Application wizard | fixed (labels only) | 5 | all | onboarding_applications.form.applicationSource |
| `applicationSubmissionStatuses` | Form Submission Statuses | Application wizard | fixed (labels only) | 4 | all | onboarding_applications.form.submissionStatus |
| `atmLocationTypes` | ATM Location Types | Application wizard | editable | 2 |  | onboarding_applications.form.nearestAtms.siteType, onboarding_applications.form.hitachiAtms.siteType, franchises.dossier.nearestAtms.siteType, franchises.dossier.hitachiAtms.siteType |
| `businessNatures` | Business Natures | Application wizard | editable | 7 |  | onboarding_applications.form.businessTypeNature |
| `circles` | Circles / Zones | Application wizard | editable | 19 |  | onboarding_applications.form.circle, franchises.dossier.circle |
| `feePaymentPurposes` | Fee / Deposit Purposes | Application wizard | editable | 5 |  | onboarding_applications.form.paymentPurpose |
| `gstMsmeRegistration` | GST / MSME Registration | Application wizard | fixed (labels only) | 4 | all | onboarding_applications.form.gstMsmeType |
| `incomeRanges` | Monthly Income Ranges | Application wizard | editable | 5 |  | onboarding_applications.form.estimatedMonthlyBusinessIncome |
| `investmentRanges` | Investment Capacity Ranges | Application wizard | editable | 5 |  | onboarding_applications.form.investmentCapacity |
| `meterTypes` | Meter Types | Application wizard | editable | 2 |  | onboarding_applications.form.meterType, franchises.dossier.meterType |
| `portalLoginStatuses` | Portal Login Statuses | Application wizard | editable | 4 |  | onboarding_applications.form.franchiseLoginStatus |
| `premisesOwnership` | Premises Ownership | Application wizard | editable | 4 |  | onboarding_applications.form.shopStatus, onboarding_applications.form.officeOwnership, franchises.dossier.shopStatus |
| `rbiCategories` | RBI / Site Categories | Application wizard | editable | 6 |  | onboarding_applications.form.rbiCategory, franchises.dossier.rbiCategory, projects.siteCategory |
| `shopFormats` | Shop Formats (Site Type) | Application wizard | editable | 2 |  | onboarding_applications.form.siteType, franchises.dossier.siteType, sites.shopFormat |
| `territoryExclusivity` | Territory Exclusivity | Application wizard | editable | 3 |  | onboarding_applications.form.territoryExclusivity |
| `territoryMappingStatuses` | Territory Mapping Statuses | Application wizard | editable | 3 |  | onboarding_applications.form.territoryMappingStatus |
| `territoryTypes` | Territory Types | Application wizard | editable | 4 |  | onboarding_applications.form.territoryType |
| `tisTypes` | TIS Types | Application wizard | editable | 3 |  | onboarding_applications.form.tisType, franchises.dossier.tisType |
| `verificationStatuses` | Verification Statuses | Application wizard | editable | 11 |  | onboarding_applications.form.kycVerificationStatus, onboarding_applications.form.bankAccountVerificationStatus, onboarding_applications.form.backgroundVerificationStatus |
| `closureFnfPaymentModes` | FNF Payment Modes | Closure | fixed (labels only) | 7 | all | site_closures.payment.mode |
| `closureReasons` | Site Closure Reasons | Closure | editable | 8 | Other | site_closures.reason |
| `fnfDeductionHeads` | FNF Deduction Heads | Closure | editable | 5 |  | site_closures.fnf.deductions.head |
| `fnfOutstandingHeads` | FNF Outstanding Heads | Closure | editable | 5 | ALF outstanding | site_closures.fnf.outstanding.head |
| `networkStatuses` | Network Statuses | Franchise record | fixed (labels only) | 7 | all | franchises.status |
| `franchiseUploadCategories` | Franchise Upload Categories | Franchise uploads | editable | 5 |  | franchise_uploads.category |
| `mobileUploadCategories` | Franchise upload categories (app) | Franchise uploads | editable | 5 |  | franchise_uploads.category |
| `kycDocTypes` | KYC Document Types | KYC | editable | 13 | Other Document | franchise_uploads.docType |
| `kycEntityTypes` | KYC entity types | KYC | editable (lists: review / upload) | 9 |  | kyc_cases.fields.entityType |
| `crmTeams` | CRM Teams | Network registration | editable | 4 |  | franchises.assignedTeam, network_registrations.form.assignedTeam |
| `franchiseEntityTypes` | Entity Types | Network registration | fixed (labels only) | 7 | all | franchises.entity, network_registrations.form.entity, franchise_change_requests.toEntity, onboarding_applications.form.businessType, franchises.dossier.businessType, kyc_cases.fields.entityType |
| `networkParentKinds` | Parent Types | Network registration | fixed (labels only) | 4 | all | franchises.parent.kind, network_registrations.form.parentKind, transfers.next.kind, exits.networkTo.kind, franchise_change_requests.toParent.kind |
| `networkTiers` | Network Tiers | Network registration | fixed (labels only) | 3 | all | franchises.tier, network_registrations.tier, exits.tier |
| `vendors` | Registered vendors | Sourcing | existing category | (existing rows) |  |  |
| `transferScopes` | Transfer Scopes | Transfers | fixed (labels only) | 5 | all | transfers.scope |
| `transferTypes` | Transfer Types | Transfers | fixed (labels only) | 7 | all | transfers.type |

### Projects (15)

| Key | Title | Module | Kind | Seeded values | Reserved | Usage sources |
|---|---|---|---|---|---|---|
| `installationLiveStatuses` | Installation go-live statuses | Installation | fixed (labels only) | 2 | all | site_installations.activation.techLive, site_installations.activation.cashLive |
| `installationReassignRoles` | Installation reassign roles | Installation | fixed (labels only) | 2 | all |  |
| `siteStepStatuses` | Project step statuses | Progress | fixed (labels only) | 6 | all | sites.installation |
| `projectOwnershipFields` | Project ownership fields | Projects | fixed (labels only) | 2 | all | projects.ownership.field |
| `machineTypes` | Machine types (ATM makes) | Site master | existing category | (existing rows) | CRM |  |
| `plans` | Plans (with SD amount) | Site master | existing category | (existing rows) |  |  |
| `projectTypes` | Project types | Site master | existing category | (existing rows) |  | sites.projectType |
| `settlementTypes` | Settlement types | Site master | existing category, fixed codes | (existing rows) | all |  |
| `siteTypes` | Site types (funding model) | Site master | existing category, fixed codes | (existing rows) | all | sites.siteType |
| `siteHandoverChecks` | Operations takeover checks | Sites | fixed (labels only) | 6 | all |  |
| `siteSettlementStatuses` | Settlement statuses | Sites | fixed (labels only) | 3 | all | sites.account.settlement, sites.settlementRequest.to |
| `staffMappingParentKinds` | Staff mapping types | Sites | fixed (labels only) | 4 | all | franchises.parent.kind |
| `tisCreatedBy` | TIS created by | TIS | existing category | (existing rows) | OTHER |  |
| `tisSiteModels` | TIS site models | TIS | fixed (labels only) | 2 | all | sites.tis.model |
| `tisWorkStatuses` | TIS work statuses | TIS | fixed (labels only) | 4 | all |  |

### Operations (46)

| Key | Title | Module | Kind | Seeded values | Reserved | Usage sources |
|---|---|---|---|---|---|---|
| `alfForecastTypes` | ALF forecast types | ALF | fixed (labels only) | 3 | all | alf_forecasts.type |
| `alfPurposes` | ALF purposes | ALF | editable | 6 | Other | alf_records.purpose |
| `alfRecoveryModes` | ALF recovery types | ALF | fixed (labels only) | 2 | all | alf_records.recoveries.mode |
| `alfRequestedTo` | ALF requested to | ALF | editable | 2 |  | alf_forecasts.requestedTo |
| `callPurposes` | Call purposes / topics | Calling | editable | 22 |  | calling_records.purpose |
| `callStatuses` | Call statuses | Calling | fixed (labels only) | 2 | all | calling_records.callStatus |
| `craAgencies` | CRA agencies | Cash | existing category | 5 (seedRev 2) | CMS | cash_forecasts.craFeasibility |
| `cashBoxTypes` | Cash form box types | Cash / CBR | fixed (labels only) | 2 | all | cbr_records.boxType, cash_loading_records.boxType |
| `cashKinds` | Cash record kinds | Cash / CBR | fixed (labels only) | 2 | all | cbr_records.kind, cash_loading_records.kind |
| `opsAckLanguages` | Acknowledgement languages | Cash / CBR | fixed (labels only) | 2 | all | cbr_records.trail.acknowledgement.lang, cash_loading_records.trail.acknowledgement.lang |
| `cbBankStatuses` | Chargeback bank / NPCI statuses | Chargeback | editable | 4 |  | disputes_chargeback.followUps.bankStatus |
| `cbErrorDescriptions` | Chargeback error descriptions | Chargeback | editable | 6 |  |  |
| `cbEvidenceKinds` | Chargeback evidence kinds | Chargeback | fixed (labels only) | 4 | all | disputes_chargeback.evidence.files.kind |
| `cbImportSources` | Chargeback sources | Chargeback | fixed (labels only) | 2 | all | disputes_chargeback.source |
| `cbNatureOfIncident` | Chargeback nature of incident | Chargeback | editable | 6 | Chargeback Raised | disputes_chargeback.natureOfIncident |
| `cbOutcomes` | Chargeback outcomes | Chargeback | editable | 4 |  | disputes_chargeback.closure.outcome |
| `cbReviewDecisions` | Chargeback review decisions | Chargeback | fixed (labels only) | 4 | all | disputes_chargeback.review.decision |
| `cbSendStatuses` | Chargeback send statuses | Chargeback | fixed (labels only) | 3 | all | disputes_chargeback.sendStatus |
| `cbTxnConfirmations` | Chargeback transaction confirmations | Chargeback | editable | 4 |  | disputes_chargeback.evidence.txnConfirmation |
| `atmComponents` | ATM components | Complaints | editable | 10 |  | complaints.component, complaints.resolution.replacement |
| `complaintActionTypes` | Complaint action types | Complaints | fixed (labels only) | 6 | all | complaints.updates.kind |
| `complaintAssignmentTeams` | Complaint assignment teams | Complaints | fixed (labels only) | 2 | all |  |
| `complaintDepartments` | Complaint departments | Complaints | fixed (labels only) | 5 | all | complaints.department |
| `complaintDependencyKinds` | Complaint dependency kinds | Complaints | fixed (labels only) | 2 | all |  |
| `complaintImpacts` | Complaint ATM impacts | Complaints | fixed (labels only) | 3 | all | complaints.impact |
| `complaintOutcomes` | Complaint resolution outcomes | Complaints | fixed (labels only) | 3 | all | complaints.resolution.outcome |
| `complaintPriorities` | Complaint priorities | Complaints | fixed (labels only) | 4 | all | complaints.priority |
| `complaintReportingAuthorities` | Complaint reporting authorities | Complaints | fixed (labels only) | 3 | all | complaints.reportingAuthority |
| `complaintStatuses` | Complaint statuses | Complaints | fixed (labels only) | 3 | all | complaints.status |
| `complaintSubStatuses` | Complaint sub-statuses | Complaints | fixed (labels only) | 8 | all | complaints.subStatus, complaints.updates.subStatus |
| `engineerTypes` | Engineer types | Complaints | existing category | (existing rows) |  |  |
| `eodAuditReasons` | Cash audit reasons | EOD | editable | 7 | Random audit, Other operational requirement / dispute | eod_records.auditReason |
| `eodCategories` | EOD categories | EOD | editable | 6 |  | eod_records.category |
| `eodMonthlyFundTypes` | Monthly EOD funding types | EOD | fixed (labels only) | 4 | all |  |
| `eodPurposes` | EOD purposes | EOD | fixed (labels only) | 16 | all | eod_records.purpose |
| `cashForecastKinds` | Cash forecast kinds | Forecast | fixed (labels only) | 3 | all | cash_forecasts.kind |
| `ftdMachineTypes` | Failed-txn dispute machine types | FTD | fixed (labels only) | 2 | all |  |
| `ftdOutcomes` | Failed-txn dispute outcomes | FTD | editable | 5 |  | disputes_ftd.resolution.outcome |
| `ftdResponseFrom` | Failed-txn dispute response sources | FTD | editable | 4 |  | disputes_ftd.responses.from |
| `ftdTxnTypes` | Failed-txn dispute transaction types | FTD | editable | 5 |  | disputes_ftd.txnType |
| `hampMachineTypes` | HAMP machine types | HAMP | fixed (labels only) | 2 | all | hamp_rows.type |
| `opsChecklistStatuses` | HAMP / SF checklist statuses | HAMP | editable | 8 | Hamp Updated | hamp_rows.status |
| `hubLocations` | RP roll hub locations | RP rolls | editable | 10 |  | rp_rolls.hubLocation |
| `rpMachineTypes` | RP roll / SF machine types | RP rolls | fixed (labels only) | 3 | all | rp_rolls.machineType |
| `rpDeliveryStatuses` | RP roll delivery statuses | RP rolls | fixed (labels only) | 7 | all | rp_rolls.deliveryStatus |
| `wlaOperators` | WLA operators | WLA indent | editable | 1 | HPY | wla_indents.wla |
| `workflowPriorities` | Workflow task priorities | Workflow | fixed (labels only) | 4 | all | tasks.priority |

### Finance & Accounts (73)

| Key | Title | Module | Kind | Seeded values | Reserved | Usage sources |
|---|---|---|---|---|---|---|
| `bankBranches` | Bank branches | Banks & accounts | existing category | (existing rows) |  |  |
| `banks` | Banks | Banks & accounts | existing category | (existing rows) |  |  |
| `bmBusinessModels` | BM business models | BM payouts | editable | 2 |  | payout_site_categories.businessModel, payout_bm_sites.businessModel |
| `bmExpenseHeads` | BM expense heads | BM payouts | fixed (labels only) | 6 | all | payout_site_categories.expenseRules, payout_bm_expenses.head |
| `bmShareRules` | BM partner share rules | BM payouts | editable | 6 | None | payout_site_categories.partnerShareRule |
| `bmSiteMapTo` | BM site map-to levels | BM payouts | fixed (labels only) | 3 | all |  |
| `payoutActiveStatuses` | BM category / site statuses | BM payouts | fixed (labels only) | 2 | all | payout_site_categories.status, payout_bm_sites.status |
| `clfCounts` | CLF instalment counts | CLF | fixed (labels only) | 10 | all | finance_clf.data.clfStatus |
| `settlementChannels` | Settlement channels | CLF | editable | 3 |  | finance_clf.data.settlementBank |
| `companyAccountPurposes` | Company bank account purposes | Company settings | fixed (labels only) | 5 | all | company_settings.bankAccounts.purpose |
| `settlementAccountTypes` | Settlement account types | Company settings | editable | 4 |  | finance_settlement_banks.data.accountType |
| `settlementBankStatuses` | Settlement bank statuses | Company settings | fixed (labels only) | 4 | all | finance_settlement_banks.data.bankStatus |
| `settlementCycles` | Settlement cycles | Company settings | editable | 3 |  | finance_settlement_banks.data.settlementCycle |
| `gstApplicability` | GST applicability | GST | fixed (labels only) | 2 | all | finance_gst_mappings.data.gstStatus |
| `gstFilingFrequencies` | GST filing frequencies | GST | editable | 2 |  | finance_gst_mappings.data.filingFrequency, finance_gst_mappings.data.recipient.filingFrequency |
| `gstInvoiceStatuses` | GST invoice statuses | GST | fixed (labels only) | 4 | all | finance_gst_invoices.data.invoiceStatus |
| `gstPaymentStatuses` | GST invoice payment statuses | GST | fixed (labels only) | 4 | all | finance_gst_invoices.data.paymentStatus |
| `gstRates` | GST rates (%) | GST | fixed (labels only) | 5 | all |  |
| `gstRegistrationTypes` | GST registration types | GST | fixed (labels only) | 4 | all | finance_gst_mappings.data.registrationType, finance_gst_mappings.data.recipient.registrationType |
| `gstRunSources` | GST run data sources | GST | fixed (labels only) | 2 | all |  |
| `gstSplitRates` | CGST / SGST rates (%) | GST | fixed (labels only) | 5 | all |  |
| `gstVerificationStatuses` | GST verification statuses | GST | fixed (labels only) | 4 | all | finance_gst_mappings.data.verificationStatus |
| `bankAccountTypes` | Bank account types | Payouts | editable | 4 |  | finance_payout_accounts.data.accountType, payout_beneficiaries.accountType, onboarding_applications.form.accountType, onboarding_employees.profile.accountStatus |
| `chequeFacility` | Cheque facility | Payouts | editable | 2 |  | onboarding_applications.form.chequeFacility, onboarding_employees.profile.chequeFacility |
| `incentiveBases` | Incentive calculation bases | Payouts | editable | 5 |  | payout_plans.incentives.basis |
| `incentiveTxnTypes` | Incentive transaction types | Payouts | editable | 3 |  | payout_plans.incentives.txnType |
| `paymentModes` | Payment modes | Payouts | editable | 16 | NEFT, UPI | finance_clf.data.paymentType, hrms_expense_claims.items.paymentMode, payout_bm_expenses.paymentMode, onboarding_applications.form.paymentMode, onboarding_employees.profile.salaryPayoutMode |
| `payoutAdjustmentKinds` | Payout line entry types | Payouts | fixed (labels only) | 2 | all |  |
| `payoutApplicableFor` | Plan applicable for | Payouts | fixed (labels only) | 3 | all | payout_plans.applicableFor |
| `payoutBeneficiaryTypes` | Payout beneficiary types | Payouts | fixed (labels only) | 5 | all | payout_beneficiaries.beneficiaryType |
| `payoutGuaranteeTypes` | Guarantee types | Payouts | fixed (labels only) | 4 | all | payout_plans.guaranteeType |
| `payoutIncentiveFrequencies` | Incentive payment frequencies | Payouts | fixed (labels only) | 3 | all | payout_plans.incentives.frequency |
| `payoutIncentiveTo` | Incentive applicable to | Payouts | fixed (labels only) | 3 | all | payout_plans.incentives.applicableTo |
| `payoutIncentiveTypes` | Incentive types | Payouts | fixed (labels only) | 3 | all | payout_plans.incentives.type |
| `payoutMappingBeneficiaries` | Plan mapping beneficiaries | Payouts | fixed (labels only) | 3 | all | payout_plan_mappings.beneficiaryType |
| `payoutPlanCategories` | Plan categories | Payouts | fixed (labels only) | 2 | all | payout_plans.planCategory |
| `payoutPlanModelTypes` | Plan model types | Payouts | fixed (labels only) | 2 | all | payout_plans.modelType |
| `payoutPlanTypes` | Payout plan types | Payouts | editable | 3 |  | payout_plans.planType |
| `payoutReleaseModes` | Payout release modes | Payouts | fixed (labels only) | 3 | all |  |
| `payoutRentalKinds` | Rental / MG configuration types | Payouts | fixed (labels only) | 4 | all | payout_plans.rentalMg.kind |
| `payoutRentalTo` | Rental / MG applicable to | Payouts | fixed (labels only) | 2 | all | payout_plans.rentalMg.applicableTo |
| `payoutRuleBmOwnership` | Rule: BM ownership | Payouts | fixed (labels only) | 2 | all | payout_rules.bmOwnership |
| `payoutRuleExpenseAccounting` | Rule: expense accounting | Payouts | fixed (labels only) | 3 | all | payout_rules.expenseAccounting |
| `payoutRuleNegativeProfitTreatments` | Rule: negative profit treatment | Payouts | fixed (labels only) | 4 | all | payout_rules.negativeProfitTreatment |
| `payoutRulePartnerShareBases` | Rule: partner share basis | Payouts | fixed (labels only) | 3 | all | payout_rules.partnerShareBasis |
| `payoutRuleStaffExpenseModes` | Rule: staff expense mode | Payouts | fixed (labels only) | 2 | all | payout_rules.staffExpenseMode |
| `payoutRuleTlAllocations` | Rule: TL allocation | Payouts | fixed (labels only) | 2 | all | payout_rules.tlAllocation |
| `payoutRuleTlShareTypes` | Rule: TL share type | Payouts | fixed (labels only) | 3 | all | payout_rules.tlShareType |
| `payoutVerticals` | Payout verticals | Payouts | fixed (labels only) | 2 | all | payout_plans.vertical, payout_plan_mappings.vertical, payout_site_categories.vertical, payout_batches.vertical, payout_beneficiaries.vertical |
| `tlPaymentStatuses` | TL share payment statuses | Payouts | fixed (labels only) | 3 | all | payout_tl_shares.payment |
| `tlProfitShareTypes` | TL profit sharing types | Payouts | fixed (labels only) | 2 | all | payout_tl_rules.type |
| `accountOpeningStatuses` | Account opening statuses | Registers | fixed (labels only) | 3 | all | finance_account_openings.data.accountStatus |
| `accountOpeningTypes` | Account opening types | Registers | editable | 2 |  | finance_account_openings.data.accountType |
| `financeDocTypes` | Finance document types | Registers | editable (lists: 7 registers) | 20 | PAN Card, Aadhaar No. | finance_settlement_mappings.data.vendorKyc.docType, files.purpose |
| `financePanGroupStatuses` | PAN group statuses | Registers | fixed (labels only) | 3 | all |  |
| `financeRecordStatuses` | Finance record approval statuses | Registers | fixed (labels only) | 5 | all | finance_security_deposits.status, finance_clf.status, finance_gst_invoices.status, finance_gst_mappings.status, finance_settlement_mappings.status, finance_settlement_banks.status, finance_ac_change_requests.status, finance_account_openings.status, finance_payout_accounts.status, finance_tds_compliance.status, finance_salaries.status, finance_staff_expenses.status, finance_overage_payments.status, finance_icici_sr.status |
| `iciciSrStatuses` | ICICI SR statuses | Registers | fixed (labels only) | 3 | all | finance_icici_sr.data.srStatus |
| `overagePaymentModes` | Overage payment modes | Registers | fixed (labels only) | 8 | all | finance_overage_payments.data.paymentMode |
| `overagePaymentTypes` | Overage payment types | Registers | editable + inline add | 5 |  | finance_overage_payments.data.paymentType |
| `payoutAccountStatuses` | Payout account statuses | Registers | fixed (labels only) | 3 | all | finance_payout_accounts.data.payoutStatus |
| `salaryMonths` | Salary months | Registers | fixed (labels only) | 12 | all | finance_salaries.data.month |
| `salaryPaymentStatuses` | Salary payment statuses | Registers | fixed (labels only) | 3 | all | finance_salaries.data.paymentStatus |
| `settlementMappingTypes` | Settlement mapping types | Registers | fixed (labels only) | 3 | all | finance_settlement_mappings.data.mappingType |
| `staffExpenseCategories` | Staff expense categories | Registers | editable | 8 |  | finance_staff_expenses.data.category |
| `staffExpensePaymentStatuses` | Staff expense payment statuses | Registers | fixed (labels only) | 4 | all | finance_staff_expenses.data.paymentStatus |
| `depositCategories` | Deposit categories | Security deposit | editable | 4 | Security Deposit | finance_security_deposits.data.depositCategory |
| `payeeAccounts` | Payee accounts (SD) | Security deposit | existing category | (existing rows) |  |  |
| `sdDepositStatuses` | SD deposit statuses | Security deposit | fixed (labels only) | 5 | all | finance_security_deposits.data.sdStatus |
| `sdPaymentTypes` | SD payment types | Security deposit | fixed (labels only) | 8 | all | finance_security_deposits.data.paymentType |
| `tdsComplianceStatuses` | TDS compliance statuses | TDS | fixed (labels only) | 4 | all | finance_tds_compliance.data.complianceStatus |
| `tdsForm15GStatuses` | Form 15G / 15H statuses | TDS | fixed (labels only) | 4 | all | finance_tds_compliance.data.form15GStatus |
| `tdsRates` | TDS rates (%) | TDS | fixed (labels only) | 4 | all |  |
| `tdsSections` | TDS sections | TDS | editable | 4 |  | finance_tds_compliance.data.sectionCode |

### Legal & Compliance (22)

| Key | Title | Module | Kind | Seeded values | Reserved | Usage sources |
|---|---|---|---|---|---|---|
| `chequeAckStatuses` | Cheque acknowledgement statuses | Cheques | fixed (labels only) | 4 | all | legal_cheques.acknowledgement |
| `chequeAllottedTo` | Cheque allotted to | Cheques | fixed (labels only) | 4 | all | legal_cheques.chequeEntries.allottedTo |
| `chequeDispatchTo` | Cheque dispatched to | Cheques | editable | 3 |  | legal_cheques.dispatchedTo |
| `chequeDocTypes` | Cheque document types | Cheques | editable | 2 | Cheque Scan PDF | legal_cheques.documentType |
| `chequePartyTypes` | Cheque party types | Cheques | editable | 6 | FR | legal_cheques.type |
| `mobileKycDocTypes` | KYC document types (app) | KYC documents | editable | 13 | Other Document | franchise_uploads.docType |
| `legalCourierDirections` | Legal courier directions | Legal courier | editable | 3 | To Franchise, From Franchise | legal_documents.couriers.direction |
| `legalCourierStatuses` | Legal courier statuses | Legal courier | fixed (labels only) | 4 | all | legal_documents.couriers.status |
| `legalDocKinds` | Legal document kinds | Legal documents | fixed (labels only) | 8 | all | legal_documents.kind |
| `legalLinkStatuses` | Agreement link statuses | Legal documents | editable | 6 |  |  |
| `legalRevisionReasons` | Revision reasons | Legal documents | editable | 5 | Signed upload rejected | legal_documents.versions.superseded.reason |
| `legalUploadChoices` | Signed-copy upload choices | Legal documents | fixed (labels only) | 8 | all |  |
| `noticeTypes` | Notice types | Notices | editable | 5 |  | legal_other_docs.noticeType |
| `legalOtherCategories` | Other document categories | Other documents | editable | 11 | Legal Notice | legal_other_docs.category |
| `legalOtherStatuses` | Other document statuses | Other documents | fixed (labels only) | 5 | all | legal_other_docs.status |
| `pvcBlockLevels` | PVC block levels | PVC | fixed (labels only) | 4 | all | pvc_policy.levels.notSubmitted, pvc_policy.levels.pendingVerification, pvc_policy.levels.rejected, pvc_policy.levels.modificationRequired, pvc_policy.levels.expired, pvc_policy.levels.expiringSoon |
| `pvcModificationReasons` | PVC modification reasons | PVC | editable | 8 | OTHER | pvc_certificates.modificationCode |
| `pvcOperations` | PVC restricted operations | PVC | fixed (labels only) | 5 | all | pvc_policy.restrictedOperations |
| `pvcOverrideKinds` | PVC override kinds | PVC | fixed (labels only) | 2 | all | pvc_overrides.kind |
| `pvcPersonTypes` | PVC person types | PVC | fixed (labels only) | 5 | all | pvc_persons.personType, legal_pvc.type, pvc_policy.applicablePersonTypes |
| `pvcStatuses` | PVC statuses | PVC | fixed (labels only) | 5 | all | legal_pvc.status |
| `pvcTypes` | PVC upload types | PVC | fixed (labels only) | 5 | all | legal_pvc.type |

### HR Management (25)

| Key | Title | Module | Kind | Seeded values | Reserved | Usage sources |
|---|---|---|---|---|---|---|
| `courseTypes` | Course types | Employees | editable | 4 |  | onboarding_employees.profile.education.courseType |
| `departments` | Departments | Employees | editable | 23 | Operations, Administration, Verification, Support, Finance | employees.department, onboarding_employees.department, work_tasks.department, broadcasts.audience.departments, push_campaigns.departments, mail_messages.department, hrms_attendance.department |
| `designations` | Designations | Employees | editable | 15 |  | employees.designation, onboarding_employees.designation, push_campaigns.designations |
| `employeeJobTypes` | Employee job types | Employees | fixed (labels only) | 2 | all | onboarding_employees.onboardAs |
| `employeeOnboardingStatuses` | Employee onboarding statuses | Employees | fixed (labels only) | 4 | all | onboarding_employees.status |
| `employeeProjects` | Employee projects | Employees | editable | 5 |  | onboarding_employees.project, onboarding_employees.profile.salaryBookedUnderProject |
| `functionalRoles` | Functional roles | Employees | editable | 5 |  | onboarding_employees.profile.functionalRole |
| `geoFences` | Geo-fencing zones | Employees | editable | 6 |  | onboarding_employees.profile.geoFencingName |
| `skills` | Skills | Employees | editable | 9 |  | onboarding_employees.profile.skills |
| `expenseHeadCategories` | Expense head categories | HRMS | editable | 4 | Other | hrms_expense_heads.category |
| `hrmsAttendanceStatuses` | Attendance statuses | HRMS | fixed (labels only) | 4 | all | hrms_attendance.status |
| `hrmsExpenseHeadApplicability` | Expense head applies to | HRMS | fixed (labels only) | 4 | all | hrms_expense_heads.applicableTo |
| `hrmsExpenseSegments` | Expense claim types | HRMS | fixed (labels only) | 3 | all | hrms_expense_claims.segment |
| `hrmsLeaveTypes` | Leave types | HRMS | fixed (labels only) | 4 | all | hrms_leaves.type |
| `hrmsRegularisationStatuses` | Regularisation requested statuses | HRMS | fixed (labels only) | 2 | all | hrms_regularisations.requestedStatus |
| `travelModes` | Travel modes | HRMS | editable | 5 |  | hrms_expense_claims.items.travelMode |
| `bloodGroups` | Blood groups | Personal details | editable | 8 |  | onboarding_employees.profile.bloodGroup |
| `genders` | Genders | Personal details | editable | 4 |  | onboarding_employees.profile.gender, onboarding_applications.form.gender |
| `maritalStatuses` | Marital statuses | Personal details | editable | 5 |  | onboarding_employees.profile.maritalStatus, onboarding_applications.form.maritalStatus |
| `nationalities` | Nationalities | Personal details | editable | 2 |  | onboarding_employees.profile.nationality |
| `qualifications` | Educational qualifications | Personal details | editable | 5 |  | onboarding_applications.form.educationalQualification |
| `taskKinds` | Task kinds | Tasks | fixed (labels only) | 3 | all | work_tasks.kind |
| `taskPriorities` | Task priorities | Tasks | fixed (labels only) | 4 | all | work_tasks.priority |
| `taskRegions` | Task regions | Tasks | fixed (labels only) | 4 | all | work_tasks.region |
| `taskStatuses` | Task statuses | Tasks | fixed (labels only) | 6 | all | work_tasks.status |

### System Configuration (21)

| Key | Title | Module | Kind | Seeded values | Reserved | Usage sources |
|---|---|---|---|---|---|---|
| `backupScopes` | Backup scopes | Backup | fixed (labels only) | 3 | all |  |
| `cities` | Cities | Locations | existing category | (existing rows) |  |  |
| `districts` | Districts | Locations | existing category | (existing rows) |  |  |
| `states` | States / UTs | Locations | existing category | (existing rows) |  |  |
| `orgUnitTypes` | Org unit types | Org units | editable | 4 |  | setup_org_units.type |
| `reportFormats` | Report schedule formats | Reports | fixed (labels only) | 2 | all | report_schedules.format |
| `reportFrequencies` | Report schedule frequencies | Reports | fixed (labels only) | 3 | all | report_schedules.frequency |
| `escalationCategories` | Escalation incident categories | SLA & escalation | editable | 5 |  | setup_escalation_contacts.category |
| `escalationChannels` | Escalation channels | SLA & escalation | editable | 9 | Email | setup_escalation_contacts.channels |
| `escalationContactStatuses` | Escalation contact statuses | SLA & escalation | fixed (labels only) | 2 | all | setup_escalation_contacts.status |
| `slaCategories` | SLA categories | SLA & escalation | editable | 6 | Complaint Resolution | setup_sla_rules.category |
| `slaSeverities` | SLA severities | SLA & escalation | fixed (labels only) | 4 | all | setup_sla_rules.severity |
| `ticketCategories` | Support ticket types | Support tickets | editable | 6 |  | support_tickets.category |
| `ticketPriorities` | Support ticket priorities | Support tickets | fixed (labels only) | 3 | all | support_tickets.priority |
| `ticketStatuses` | Support ticket statuses | Support tickets | fixed (labels only) | 5 | all | support_tickets.status |
| `checklistPhotoRules` | Installation checklist photo rules | Workflow | fixed (labels only) | 3 | all | install_checklists.readiness.photos, install_checklists.equipment.photos |
| `workflowEvents` | Workflow trigger events | Workflow | fixed (labels only) | 10 | all | emailtemplates.event |
| `workflowModules` | Workflow modules | Workflow | fixed (labels only) | 21 | all | tasks.module, emailtemplates.module, setup_sla_rules.module, setup_escalation_contacts.modules |
| `workflowTemplateCopyRoles` | Email template CC / BCC roles | Workflow | fixed (labels only) | 9 | all |  |
| `workflowTemplateRecipients` | Email template recipients | Workflow | fixed (labels only) | 6 | all | emailtemplates.to, emailtemplates.ccRoles |
| `workflowTemplateTimings` | Email template timings | Workflow | fixed (labels only) | 5 | all | emailtemplates.timing |

## 10. Wiring checklist by section

One table per inventory subsection: every field, its master key and the BE change. Wiring agents can split by section. FE paths are relative to `dd-fe/v2/src/modules/` unless stated; BE paths to `dd-be/src/modules/`.

### Wiring checklist: Communication (§2) and System (§10)

Defs: `dd-be/src/modules/masters/defs/communication.ts` (`COMMUNICATION_DEFS`). FE paths are relative to `dd-fe/v2/src/modules/`. BE paths are relative to `dd-be/src/modules/`.
"zMaster(key)" = the server-side master validator (accepts an active value or the record's current stored value).

### 2. Communication

#### 2.1 Broadcast, Push, Mail

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | people/broadcast/BroadcastCompose.tsx:236 | Compose › Type | B | `broadcastTypes` | replace `type: z.string().max(60)` at broadcast/routes.ts:19 with zMaster('broadcastTypes') (keep default 'Announcement', locked) | list filter `type` query (routes.ts:34) stays free string |
| 2 | …BroadcastCompose.tsx:243 | Compose › Priority | C | `broadcastPriorities` (codesLocked) | keep enum (codesLocked): routes.ts:20, model.ts:58 | service.ts:96 checks 'Critical' |
| 3 | …BroadcastCompose.tsx:250 | Compose › Language | B | `broadcastLanguages` | replace `language: z.string().max(40)` at broadcast/routes.ts:20 with zMaster('broadcastLanguages') (default 'English', locked) | |
| 4 | …BroadcastCompose.tsx:298 | Audience › Staff roles | R/C | — (record lookup: login roles) | none (keep `z.enum(ROLES)` at routes.ts:17) | |
| 5 | …BroadcastCompose.tsx:302 | Audience › Departments | B | `departments` | replace `departments: z.array(z.string().max(60))` at routes.ts:17 with array of zMaster('departments') | matched to `Employee.department` (service.ts ~26); B_DEPARTMENTS (8) must be in the `departments` seed. Also BroadcastReports.tsx:83 matrix + :138 filter |
| 6 | …BroadcastCompose.tsx:309 | Audience › Franchisees in states | B | `states` | replace `states: z.array(z.string().max(60))` at routes.ts:17 with array of zMaster('states') | matched to `Franchise.state` |
| 7 | …BroadcastCompose.tsx:286/290 | Audience › All staff / All franchisees | C | — (boolean) | none | |
| 8 | …BroadcastCompose.tsx:341 | Delivery › Channels | C | `broadcastChannels` (codesLocked) | keep enum (codesLocked): routes.ts:21 `z.enum(CHANNELS)` | service.ts:95,97 branch on In-App/Push/Email/All Channels |
| 9 | …BroadcastCompose.tsx:345 | Delivery › Publish | C | `broadcastPublishTypes` (codesLocked) | keep enum (codesLocked): routes.ts:20, model.ts:62 | scheduler |
| 10 | …BroadcastCompose.tsx:356 | Delivery › Approval level | B | `broadcastApprovalLevels` | replace `approvalLevel: z.string().max(60).optional()` at routes.ts:21 with zMaster('broadcastApprovalLevels').optional() | FE default 'HOD' (Compose.tsx:62,102): fall back to first active option |
| 11 | people/push/PushNotifications.tsx:381 | Push campaign › Org unit(s) | B→R | — (record lookup: setupcfg OrgUnit `setup_org_units.name`) | none (free array routes.ts:80); optionally validate names against OrgUnit | push topic `unit:<name>` (service.ts:292). FE list `ORG_UNITS_LIST` (@/data/pushNotifications.ts:24) is stale. Sentinel 'All Organization Units' stored when empty (service.ts:284) |
| 12 | …PushNotifications.tsx:391 | Push › Department(s) | B | `departments` | replace `departments: z.array(z.string().max(100))` at routes.ts:80 with array of zMaster('departments') + accept sentinel 'All Departments' | topic `dept:<name>`: values must not change. `DEPARTMENTS_LIST` (6) must be in the `departments` seed |
| 13 | …PushNotifications.tsx:401 | Push › Designation(s) | B | `designations` | replace `designations: z.array(z.string().max(100))` at routes.ts:80 with array of zMaster('designations') + accept sentinel 'All Designations' | `DESIGNATIONS_LIST` (6) must be in the `designations` seed |
| 14 | …PushNotifications.tsx:411 | Push › Audience | B* | `pushAudiences` | replace `audience: z.string().max(120)` at routes.ts:80 with zMaster('pushAudiences') (default 'All Active Users (System-wide)', locked) | topic `audience:<value>` (service.ts:292). FE filters out `startsWith('All ')` |
| 15 | people/email/ComposeDialog.tsx:248 | Compose mail › Priority | C | `mailPriorities` (codesLocked) | keep enum (codesLocked): mail/routes.ts:45, model.ts:68 | service.ts:264 sorts by const order |
| 16 | …ComposeDialog.tsx:255 | Compose mail › Department | B | `departments` | replace `department: z.string().max(60)` at mail/routes.ts:45 with zMaster('departments') (allow '') | MAIL_DEPTS (Support, Finance, Legal, Verification, Projects, Sales) are queue names; must be in the `departments` seed, or the owner may split a `mailDepartments` key |
| 17 | people/email/MailRecord.tsx:294 | Mail record › Status | C | `mailStatuses` (codesLocked) | keep enum (codesLocked): mail/routes.ts:65, model.ts:70 | |
| 18 | …MailRecord.tsx:308 | Mail record › Priority | C | `mailPriorities` (codesLocked) | keep enum (codesLocked): mail/routes.ts:65 | |
| 19 | …MailRecord.tsx:321 | Mail record › Assign to | R | — (record lookup) | none | employees |

#### 2.2 Postal & Courier (Dak)

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 20 | operations/daak/InwardTab.tsx:68 | Inward › Receiving branch / hub | B | `dakBranches` | replace `branch: z.string().trim().max(80)` at courier/routes.ts:125 with zMaster('dakBranches') (allow '') | FE const sumitFields.ts:12; BE const courier/model.ts:23 and GET /courier/meta (routes.ts:54) |
| 21 | …InwardTab.tsx:69 | Inward › Courier / postal mode | C | `dakModes` (codesLocked) | keep enum (codesLocked): routes.ts:125, model.ts:89 | docket required for 'Courier' (routes.ts:141,175; FE :48); 'Hand Delivery'/'Speed Post' set courier (FE :69,:76) |
| 22 | …InwardTab.tsx:70 | Inward › Courier service provider | B→A | `couriers` | none (free `courierCompany` routes.ts:125); switch FE from static `COURIER_OPTIONS` to the courier master | Hand Delivery / By Hand reserved (FE BY_HAND sumitFields.ts:22) |
| 23 | …InwardTab.tsx:82 | Inward › Handled by staff | R | — (record lookup) | none | |
| 24 | …InwardTab.tsx:83 | Inward › Internal recipient department | B | `dakDepartments` | replace `department: z.string().default('')` at routes.ts:129 with zMaster('dakDepartments') (allow '') | presence needed for status Assigned (routes.ts:120). FE list has 5, BE 12 |
| 25 | …InwardTab.tsx:90 | Inward › Envelope type | B | `dakEnvelopeTypes` | replace `envelope.type: z.string()` at routes.ts:127 with zMaster('dakEnvelopeTypes') (allow '') | |
| 26 | …InwardTab.tsx:92 | Inward › Document category | B | `dakDocumentCategories` | replace `documentType: z.string().min(2)` at routes.ts:128 with zMaster('dakDocumentCategories') | stored in `dak_inward.documentType`; older records hold old `DOCUMENT_TYPES` values (FE `withCurrent`) |
| 27 | …InwardTab.tsx:97 | Inward › Cheque included? | C | — (boolean) | none | |
| 28 | …InwardTab.tsx:110 | Inward › Owner | R | — (record lookup) | none | |
| 29 | …InwardTab.tsx:111 | Inward › Rack / storage location | B | `dakRacks` | replace `rack: z.string().default('')` at routes.ts:129 with zMaster('dakRacks') (allow '') | presence ⇒ Stored (routes.ts:121) |
| 30 | …InwardTab.tsx:123 (+ :339 record) | Inward › Tags | B | `dakTags` (allowInlineAdd) | replace `tags: z.array(z.string())` at routes.ts:130 with array of zMaster('dakTags'), or inline-add unknown tags | TagPicker allows custom tags today |
| 31 | …InwardTab.tsx:388 | Transfer custody › Hand over to | R | — (record lookup) | none | |
| 32 | …InwardTab.tsx:389 | Transfer custody › New storage location | B | `dakRacks` | replace `location: z.string().default('')` at routes.ts:200 with zMaster('dakRacks') (allow '') | written to `rack` (routes.ts:208) |
| 33 | …InwardTab.tsx:447 | Cheque linking › Drawn-on bank | B | `banks` | replace `bankName: z.string().trim().min(2).max(80)` at routes.ts:415 with zMaster('banks') | `CHEQUE_BANKS` (7) sumitFields.ts:32 → banks seed |
| 34 | …InwardTab.tsx:454 | Cheque linking › Link type | C | `dakChequeLinkTypes` (codesLocked) | keep enum (codesLocked): routes.ts:417, model.ts:244 | FE labels from sumitFields.ts:34 seeded as labels |
| 35 | operations/daak/OutwardTab.tsx:217 | Outward › Dispatching branch / hub | B | `dakBranches` (options with `meta.dispatch`) | replace `branch: z.string().trim().max(80)` at routes.ts:235 with zMaster('dakBranches') (allow '') | FE `DISPATCH_BRANCHES = slice(0,4)` → filter on meta.dispatch |
| 36 | …OutwardTab.tsx:222 | Outward › Address | R | — (record lookup) | none | |
| 37 | …OutwardTab.tsx:224 | Outward › Courier provider (ComboAdd) | A | `couriers` | none (free, auto-added routes.ts:289) | BY_HAND_COURIERS skip AWB (routes.ts:275): Hand Delivery / By Hand locked in `couriers` |
| 38 | …OutwardTab.tsx:234 | Outward › Dispatching department | B | `dakDepartments` | replace `department: z.enum(DAK_DEPARTMENTS)` at routes.ts:240 with zMaster('dakDepartments') (no mongoose enum; model.ts:181 area is plain String) | also passed to HRMS expense (routes.ts:262) |
| 39 | …OutwardTab.tsx:239 | Outward › Handled by staff | R | — (record lookup) | none | |
| 40 | …OutwardTab.tsx:255 | Outward › Document (ComboAdd) | A | `dakDocumentTypes` | none (free, auto-added) | 'Other' not auto-added |
| 41 | …OutwardTab.tsx:269 | Outward › Dispatching an inward dak? | R | — (record lookup) | none | |
| 42 | …OutwardTab.tsx:284 | Outward › Charges paid by | C | `dakPaidByKinds` (codesLocked) | keep enum (codesLocked): routes.ts:240, model.ts:181 | FE form offers Company, Employee only (OutwardTab.tsx:35); BE also Department |
| 43 | …OutwardTab.tsx:298 | Outward › Employee who paid | R | — (record lookup) | none | |
| 44 | …OutwardTab.tsx:308 | Outward › Cost centre | R | — (record lookup) | none | |
| 45 | …OutwardTab.tsx:334 | Outward › Cheque enclosed? | C | — (boolean) | none | |
| 46 | …OutwardTab.tsx:86 | Outward cheque rows › Bank name | B | `banks` | replace `bankName: z.string().trim().min(2).max(80)` at routes.ts:232 with zMaster('banks') | datalist today (free text allowed) |
| 47 | …OutwardTab.tsx:534 | Outward record › Delivery status | C | `dakDeliveryStatuses` (codesLocked) | keep enum (codesLocked): routes.ts:353, model.ts:191 | POD / reason logic routes.ts:358-368 |

Also: `daak/AddressTab.tsx:61` and `setup/workflow/AddressMaster.tsx:243` State free text → `states` (BE `dak_addresses.state`, free).

### 10. System

#### 10. System (setup config, workflow templates, support, reports)

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | setup/config/ComplaintTypes.tsx:256 | Complaint type › Category | A | — (Complaint Type master categories) | none | |
| 2 | …ComplaintTypes.tsx:264 | Complaint type › FLM required | C | — (boolean) | none | |
| 3 | …ComplaintTypes.tsx:270 | Complaint type › Active | C | — (boolean) | none | |
| 4 | …ComplaintTypes.tsx:276 | Complaint type › Priority | C | `complaintPriorities` (owned by §5 complaints) | keep enum (codesLocked): setupcfg/routes.ts:230, complaints/typeMaster.ts:46 | FE `CT_PRIORITIES` = complaints `PRIORITIES` |
| 5 | …ComplaintTypes.tsx:281 | Complaint type › Department | C | `complaintDepartments` (owned by §5 complaints) | keep enum (codesLocked): setupcfg/routes.ts:227, complaints/typeMaster.ts:44 | escalation matrix keyed by department |
| 6 | …ComplaintTypes.tsx:286 | Complaint type › Engineer type | B→A | `engineerTypes` | replace `z.enum(ENGINEER_TYPES)` at setupcfg/routes.ts:228 with zMaster('engineerTypes') + drop mongoose enum at complaints/typeMaster.ts:45 | FE const complaintTypeData.ts:8 |
| 7 | setup/config/SlaRules.tsx:352 | SLA rule › Category | B* | `slaCategories` | replace `z.enum(SLA_CATEGORIES)` at setupcfg/routes.ts:53 (and filter :65) with zMaster('slaCategories') + drop mongoose enum at setupcfg/model.ts:48 | 'Complaint Resolution' locked (COMPLAINT_SLA_CATEGORY model.ts:9, complaints/sla.ts:8, ensureDefaults.ts:50) |
| 8 | …SlaRules.tsx:357 | SLA rule › Severity | C | `slaSeverities` (codesLocked) | keep enum (codesLocked): setupcfg/routes.ts:54, model.ts:49 | = complaint priority |
| 9 | …SlaRules.tsx:378 | SLA rule › Workflow module | C | `workflowModules` (codesLocked) | keep enum (codesLocked): setupcfg/routes.ts:60, model.ts:55 | FE has 19, BE 21 |
| 10 | EscalationHierarchy.tsx:366 | Contact › Level | C | — (numeric 1–5, keep in code) | none | `ESC_LEVEL_TITLES` |
| 11 | …EscalationHierarchy.tsx:371 | Contact › Incident category | B | `escalationCategories` | replace `category: req('Incident category', 80)` at setupcfg/routes.ts:98 with zMaster('escalationCategories') | FE local `CATEGORIES` :37; FE form default 'Cash Exhaustion & CBR' (:87) → first active |
| 12 | …EscalationHierarchy.tsx:394 | Contact › Status | C | `escalationContactStatuses` (codesLocked) | keep enum (codesLocked): setupcfg/routes.ts:105, model.ts:91 | |
| 13 | …EscalationHierarchy.tsx:400 | Contact › Workflow modules | C | `workflowModules` (codesLocked) | keep enum (codesLocked): setupcfg/routes.ts:107, model.ts:93 | |
| 14 | …EscalationHierarchy.tsx:114 | Contact › Channels (no control) | B | `escalationChannels` | replace `z.array(z.enum(ESC_CHANNELS))` at setupcfg/routes.ts:104 with array of zMaster('escalationChannels') (no mongoose enum) | add a picker; FE hard-codes ['Email','SMS'] |
| 15 | OrgUnitList.tsx:281 | Org unit › Unit type | B | `orgUnitTypes` | replace `z.enum(ORG_TYPES)` at setupcfg/routes.ts:146 (and filter :158) with zMaster('orgUnitTypes') + drop mongoose enum at setupcfg/model.ts:119 | FE `TYPES` :15 + `TYPE_TONE` :16 keyed by type → default tone for new types |
| 16 | …OrgUnitList.tsx:286 | Org unit › Parent unit | R | — (record lookup) | none | FE `PARENTS` :17 is static |
| 17 | …OrgUnitList.tsx:310 | Org unit › Status | C | — (boolean: Active/Inactive) | none | `CFG_STATUSES` |
| 18 | setup/workflow/Checklists.tsx:188 | Checklist row › Photo rule | C | `checklistPhotoRules` (codesLocked) | keep enum (codesLocked): projects/routes.ts:177, projects/model.ts:60 | |
| 19 | …Checklists.tsx:194/195 | Checklist row › Mandatory / Active | C | — (boolean) | none | |
| 20 | EmailTemplateForm.tsx:300 | Template › Module | C | `workflowModules` (codesLocked) | keep enum (codesLocked): workflow/routes.ts:20, workflow/model.ts:43 | |
| 21 | …EmailTemplateForm.tsx:306 | Template › Trigger event | C | `workflowEvents` (codesLocked) | keep enum (codesLocked): workflow/routes.ts:21, workflow/model.ts:44 | |
| 22 | …EmailTemplateForm.tsx:341 | Template › To | C | `workflowTemplateRecipients` (codesLocked) | keep enum (codesLocked): workflow/routes.ts:24 (+ ccRoles :31), workflow/model.ts:47 | |
| 23 | …EmailTemplateForm.tsx:347 | Template › Escalation level | C | — (numeric L0–L5, keep in code) | none | |
| 24 | …EmailTemplateForm.tsx:351/352 | Template › CC / BCC role chips | C | `workflowTemplateCopyRoles` (codesLocked) | none today (BE `cc`/`bcc` are emails, routes.ts:25-26; chips dropped in API mode — existing bug) | |
| 25 | …EmailTemplateForm.tsx:354 | Template › Timing | C | `workflowTemplateTimings` (codesLocked) | keep enum (codesLocked): workflow/routes.ts:28, workflow/model.ts:51 | |
| 26 | …EmailTemplateForm.tsx:362 | Template › Status | C | — (boolean: Active/Inactive) | none | |
| 27 | Hierarchy.tsx:174 / :275 / :370 | Reporting line / replacement / module owner | R | — (record lookup) | none | |
| 28 | Hierarchy.tsx:499 | Resolver tool › Module | C | `workflowModules` (codesLocked) | none (FE only) | |
| 29 | account/TicketsPage.tsx:354 | New ticket › Ticket type | B | `ticketCategories` | replace `z.enum(TICKET_CATEGORIES)` at support/routes.ts:40 (and filter :29) with zMaster('ticketCategories') + drop mongoose enum at support/model.ts:60 | FE hard-codes `CATEGORIES` ticketsShared.tsx:13 though `/support/meta` serves it |
| 30 | …TicketsPage.tsx:363 | New ticket › Priority | C | `ticketPriorities` (codesLocked) | keep enum (codesLocked): support/routes.ts:41, model.ts:61 | labels = FE `SLA_LABEL`; `PRIORITY_SLA_HOURS` model.ts:14 |
| 31 | TicketRecord.tsx:130 | Ticket › Status | C | `ticketStatuses` (codesLocked) | keep enum (codesLocked): support/routes.ts:49, model.ts:64 | |
| 32 | …TicketRecord.tsx:365 | Ticket › Assign to | R | — (record lookup) | none | agents |
| 33 | admin/Reports.tsx:584/598/608 | Schedule report › Report / Frequency / Format | C | Report: — (catalogue lookup); Frequency: `reportFrequencies`; Format: `reportFormats` (codesLocked) | keep enums (codesLocked): reports/routes.ts:128,134, reports/model.ts:48 | |
| 34 | admin/Backup.tsx:133 | Run backup › Scope | C | `backupScopes` (codesLocked) | none (FE-only, local) | |
| 35 | sites/hub/MasterOverview.tsx:655 | Send reminder › Send to | R | — (record lookup) | none | users |

### Filters

- BroadcastList.tsx:225 Status → `broadcastStatuses`; :245 Priority → `broadcastPriorities`; :251 Type → `broadcastTypes`; :257 Audience (departments) → `departments`
- BroadcastReports.tsx:131 Range → none (date range); :138 Department → `departments`
- Mailbox.tsx:305 Status → `mailStatuses`; :313 Priority → `mailPriorities`; :321 Department → `departments` (MAIL_DEPTS); :329 Tracker type → none (ATM/FIN/LEG, code)
- PushNotifications.tsx:179 Status → none (computed Active/Scheduled/Expired); :186 Target audience → `pushAudiences`
- daak InwardTab.tsx:508 Status → `dakInwardStatuses`; :517 Branch / Hub → `dakBranches`; :523 Courier provider → `couriers` (today static `COURIER_OPTIONS`); :529 Tag → `dakTags`
- daak OutwardTab.tsx:618 Delivery status → `dakDeliveryStatuses`; :627 Branch / Hub → `dakBranches`; :633 Courier provider → `couriers`
- ComplaintTypes.tsx:194-203 Category → Complaint Type master; FLM required / Active → boolean
- EscalationHierarchy.tsx:255 Level → none (numeric); :259 Incident category → `escalationCategories`
- OrgUnitList.tsx:204 Unit type → `orgUnitTypes`; :208 Status → boolean (Active/Inactive)
- SlaRules.tsx:261 Category → `slaCategories`; :265 Severity → `slaSeverities`; :269 Status → boolean (Active/Inactive)
- Checklists.tsx:53,144 checklist filter → none (readiness / equipment, code)
- EmailTemplates.tsx:101 Module → `workflowModules`; :102 Trigger event → `workflowEvents`; :103 Status → boolean
- EmailLog.tsx:72 Status → none (Sent/Failed/Pending, code); :73 Module → `workflowModules`; :74 Template → record lookup
- Notifications.tsx:113 Read status → boolean; :114 Module → `workflowModules`; :115 Recipient → record lookup
- WorkflowAudit.tsx:62-64 Area / Performed by / Period → none (derived / record lookup / date)
- TicketsPage.tsx:131 Priority → `ticketPriorities`; :139 Ticket type → `ticketCategories`; status tabs → `ticketStatuses`; Assigned to → record lookup
- HelpPage.tsx:49 → none (help-topic filter, not a master)
- Backup.tsx (ClientList filters) Scope → `backupScopes`

### §3 Franchise — wiring checklist

FE paths are relative to `dd-fe/v2/src/modules/` unless noted. BE paths are relative to `dd-be/src/modules/`. The application `form` is a free `z.record` (`onboarding/routes.ts:15`), stored as Mixed (`onboarding/model.ts:48`), so wizard fields need no BE change unless noted.

#### 3.1 Application wizard: unit form (`franchise/wizard/unitSteps.tsx`)

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | franchise/wizard/unitSteps.tsx:38 | Unit › State | A | `states` | none (free string) | already reads `o.states` |
| 2 | unitSteps.tsx:39 | Unit › District | A | `districts` | none (free string) | |
| 3 | unitSteps.tsx:40 | Unit › City | A | `cities` | none (free string) | drop `LOCATIONS` fallback (mock) |
| 4 | unitSteps.tsx:41 | Unit › Circle / Zone | B | `circles` (parent `states`) | none (free string) | filter by selected state; keep allowCustom |
| 5 | unitSteps.tsx:44 | Unit › RBI category | B | `rbiCategories` | none (free string) | seed has both 'Semi-Urban' (projects) and 'Semi Urban' (wizard) |
| 6 | unitSteps.tsx:48 | Unit › Site type (shop format) | B | `shopFormats` | none (free string); copied to `sites.shopFormat` at onboarding/service.ts:391 | not cat `siteTypes` |
| 7 | unitSteps.tsx:49 | Unit › TIS type | B | `tisTypes` | none (free string) | |
| 8 | unitSteps.tsx:50 | Unit › Project type | B→A | `projectTypes` | none (free string) | add 'WLA Franchise Model' to projectTypes seed |
| 9 | unitSteps.tsx:51 | Unit › Business type | C | `franchiseEntityTypes` | none on the form; copied to `franchises.entity` only on exact match (onboarding/service.ts:451-452) | today's BUSINESS_TYPES is a 6-value subset (no 'Firm') |
| 10 | unitSteps.tsx:52 | Unit › Strategy / plan | A | `plans` | none (free string) | |
| 11 | unitSteps.tsx:84 | Unit › Correspondence state | A | `states` | none (free string) | |
| 12 | unitSteps.tsx:85 | Unit › Correspondence district | A | `districts` | none (free string) | |
| 13 | unitSteps.tsx:91 | Unit › Bank name | A | `banks` | none (free string) | |
| 14 | unitSteps.tsx:92 | Unit › Branch name | A | `bankBranches` | none (free string) | |
| 15 | unitSteps.tsx:128-130 | Unit › L signage / V-SAT / AC ODU | C | — (boolean) | none | Yes/No |
| 16 | unitSteps.tsx:136 | Unit › Power availability | C | — (boolean) | none | Yes/No |
| 17 | unitSteps.tsx:137 | Unit › Meter type | B | `meterTypes` | none (free string) | inline options today |
| 18 | unitSteps.tsx:142 | Unit › Shop status | B | `premisesOwnership` | none (free string) | inline 'Rented','Owned' |
| 19 | unitSteps.tsx:143 | Unit › Shutter available | C | — (boolean) | none | Yes/No |
| 20 | unitSteps.tsx:177 | Unit › ATM table site type (per row) | B | `atmLocationTypes` | replace z.enum at franchises/dossier.ts:11 (`atmRow.siteType`) with zMaster('atmLocationTypes') allowing ''; no mongoose enum (dossier struct is Mixed, franchises/model.ts:97) | AtmTable is shared with dossier (#83) |
| 21 | unitSteps.tsx:202 | Unit › CRA coverage | C | — (boolean) | none | Yes/No |
| 22 | unitSteps.tsx:203 | Unit › CRA agency | A | `craAgencies` | none (free string) | |
| 23 | unitSteps.tsx:209 | Unit › WLA settlement bank | A | `banks` | none (free string) | |
| 24 | unitSteps.tsx:210 | Unit › WLA branch | A | `bankBranches` | none (free string) | |
| 25 | unitSteps.tsx:221 | Unit › Is there an ATM nearby? | C | — (boolean) | none; onboarding/service.ts:116-119 compares 'Yes' | |
| 26 | unitSteps.tsx:226 | Unit › Confirm no ATM nearby | C | — (boolean) | none | |
| 27 | unitSteps.tsx:280 | Unit › Document checklist status (8 rows) | C | — (boolean) | keep z.enum franchises/dossier.ts:13 | Yes/No |
| 28 | unitSteps.tsx:301 | Unit › GST / MSME registration | C | `gstMsmeRegistration` | keep codes (form free; FE branches unitSteps.tsx:302-316, :370) | |
| 29 | wizard/SourceBy.tsx:71 | Unit › Sourced by type | C | `applicationSourcedByTypes` | keep codes (form free) | switches employee / vendor picker |
| 30 | wizard/SourceBy.tsx:72 | Unit › Sourced by name | A/R | `vendors` (vendor mode) / — (record lookup) (employee mode) | none (free string) | |

#### 3.2 Application wizard: Master / Super Master form (`franchise/wizard/masterSteps.tsx`)

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 31 | franchise/ApplicationWizard.tsx:417 | Wizard › Application category | C | `applicationCategories` | keep enum (codesLocked): z.enum onboarding/routes.ts:38, mongoose enum onboarding/model.ts:46 | label map today: 'Franchise' → 'Unit Franchise (ATM Site)' |
| 32 | masterSteps.tsx:64 | Master › Franchise category | C | `applicationCategories` | keep codes (form free) | shows only Master / Super Master (filter out 'Franchise'); ApplicationWizard.tsx:98-117 branches |
| 33 | masterSteps.tsx:65 | Master › Territory type | B | `territoryTypes` | none (free string) | |
| 34 | masterSteps.tsx:66 | Master › State | A | `states` | none (free string) | |
| 35 | masterSteps.tsx:68 | Master › District | A | `districts` | none (free string) | |
| 36 | masterSteps.tsx:71 | Master › Territory exclusivity | B | `territoryExclusivity` | none (free string) | |
| 37 | masterSteps.tsx:72 | Master › Application source | C | `applicationSources` | keep codes; onboarding/service.ts:130 compares Employee/Vendor/Referral | |
| 38 | masterSteps.tsx:74 | Master › Referred by | A/R | `vendors` / — (record lookup) | none (free string) | |
| 39 | masterSteps.tsx:90 | Master › Applicant type | C | `applicantTypes` | keep codes; onboarding/service.ts:133 compares 'Individual' | spelling differs from entity list ('Pvt. Ltd.', 'Public Ltd.') |
| 40 | masterSteps.tsx:93 | Master › Business nature | B | `businessNatures` | none (free string) | |
| 41 | masterSteps.tsx:118 | Master › Gender | B | `genders` | none (free string) | owned elsewhere |
| 42 | masterSteps.tsx:119 | Master › Marital status | B | `maritalStatuses` | none (free string) | owned elsewhere; wizard uses 'Single' |
| 43 | masterSteps.tsx:122 | Master › Educational qualification | B | `qualifications` | none (free string) | owned elsewhere |
| 44 | masterSteps.tsx:123/:134 | Master › Computer literacy / FS experience | C | — (boolean) | none | Yes/No |
| 45 | masterSteps.tsx:149 | Master › Communication address same as permanent? | C | — (boolean) | none; onboarding/service.ts:147 | Yes/No |
| 46 | masterSteps.tsx:162 | Master › Address state | A | `states` | none (free string) | |
| 47 | masterSteps.tsx:179 | Master › Office ownership | B | `premisesOwnership` | none (free string) | 'Own' (here) and 'Owned' (#18) both seeded |
| 48 | masterSteps.tsx:182 | Master › Investment capacity | B | `investmentRanges` | none (free string) | |
| 49 | masterSteps.tsx:184 | Master › Estimated monthly income | B | `incomeRanges` | none (free string) | |
| 50 | masterSteps.tsx:189-193 | Master › Computer / laptop / printer / UPS / internet | C | — (boolean) | none | Yes/No |
| 51 | masterSteps.tsx:216 | Master › KYC verification status | B* | `verificationStatuses` | none (free string) | |
| 52 | masterSteps.tsx:230 | Master › Bank name | A | `banks` | none (free string) | |
| 53 | masterSteps.tsx:231 | Master › Branch name | A | `bankBranches` | none (free string) | |
| 54 | masterSteps.tsx:233 | Master › Account type | B | `bankAccountTypes` | none (free string) | owned elsewhere |
| 55 | masterSteps.tsx:237 | Master › Cheque facility | B | `chequeFacility` | none (free string) | owned elsewhere |
| 56 | masterSteps.tsx:240 | Master › Bank account verification status | B* | `verificationStatuses` | none (free string) | |
| 57 | masterSteps.tsx:275 | Master › Police verification required | C | — (boolean) | none | Yes/No |
| 58 | masterSteps.tsx:276 | Master › Police / background verification status | B* | `verificationStatuses` | none (free string) | |
| 59 | masterSteps.tsx:337 | Master › Fee / deposit applicable? | C | — (boolean) | none | Yes/No |
| 60 | masterSteps.tsx:338 | Master › Payment purpose | B | `feePaymentPurposes` | none (free string) | |
| 61 | masterSteps.tsx:339 | Master › Payment mode | B | `paymentModes` | none (free string) | owned elsewhere |
| 62 | masterSteps.tsx:345 | Master › Accounts reconciliation status | C | `applicationReconciliationStatuses` | keep codes (form free) | legacy src/pages/onboarding/wizard/validate.ts:204 compares 'Verified' — not an option (latent bug) |
| 63 | masterSteps.tsx:364 | Master › Final committee decision | C | `applicationFinalDecisions` | keep codes (form free) | validate.ts:205 compares 'Approved' |
| 64 | masterSteps.tsx:371 | Master › Portal login status | B* | `portalLoginStatuses` | none (free string) | new key (not in §14.2); nothing branches |
| 65 | masterSteps.tsx:373 | Master › Territory mapping status | B* | `territoryMappingStatuses` | none (free string) | new key (not in §14.2); nothing branches |
| 66 | masterSteps.tsx:410 | Master › Pre-submission checklist (10 rows) | C | — (boolean) | none | Yes / No / N/A tri-state, kept fixed |
| 67 | masterSteps.tsx:416 | Master › Submission status | C | `applicationSubmissionStatuses` | keep codes (form free) | validate.ts:206 compares 'Completed' |

#### 3.3 Franchise record dossier edit (`franchise/recordDossier.tsx`)

Dossier text fields are free strings: zod `max(500)` at franchises/dossier.ts:37, mongoose `String` at franchises/model.ts:97.

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 68 | franchise/recordDossier.tsx:81 | Dossier › State | B→A | `states` | none (free string) | static `STATES` (10 from LOCATIONS) today |
| 69 | recordDossier.tsx:82 | Dossier › City | B→A | `cities` | none (free string) | |
| 70 | recordDossier.tsx:83 | Dossier › Circle / zone | B | `circles` (parent `states`) | none (free string) | |
| 71 | recordDossier.tsx:87 | Dossier › RBI category | B | `rbiCategories` | none (free string) | also shows legacy `RBI_LABEL` 'Tier 1-6' labels (data/franchises.ts:141) for old values |
| 72 | recordDossier.tsx:98 | Dossier › Site type (radio) | B | `shopFormats` | none (free string) | |
| 73 | recordDossier.tsx:99 | Dossier › TIS type | B | `tisTypes` | none (free string) | |
| 74 | recordDossier.tsx:100 | Dossier › Project type | B→A | `projectTypes` | none (free string) | |
| 75 | recordDossier.tsx:101 | Dossier › Business type | B | `franchiseEntityTypes` | none (free string) | dossier copy, no branch |
| 76 | recordDossier.tsx:102 | Dossier › Plan (radio) | B→A | `plans` | none (free string) | static PLANS Sapphire/Topaz/Emerald, inconsistent with wizard |
| 77 | recordDossier.tsx:124 | Dossier › Correspondence state | B→A | `states` | none (free string) | |
| 78 | recordDossier.tsx:144 | Dossier › Shop status | B | `premisesOwnership` | none (free string) | |
| 79 | recordDossier.tsx:161-182 | Dossier › L-signage, V-SAT, AC ODU, shutter, power, CRA coverage | C | — (boolean) | none | `YN` |
| 80 | recordDossier.tsx:172 | Dossier › Meter type | B | `meterTypes` | none (free string) | |
| 81 | recordDossier.tsx:212 | Dossier › Applicant type (master dossier) | B | `applicantTypes` | none (free string) | dossier copy of #39 |
| 82 | recordDossier.tsx:728 | Dossier › Documents checklist | C | — (boolean) | keep z.enum franchises/dossier.ts:13 | Yes/No |
| 83 | recordDossier.tsx:716 (AtmTable → unitSteps.tsx:177) | Dossier › ATM tables site type | B | `atmLocationTypes` | replace z.enum at franchises/dossier.ts:11 with zMaster('atmLocationTypes') (same change as #20) | inventory line :673 is the generic radio renderer in dd-fe |

#### 3.4 Network registration, profile, record, KYC, transfer, exit, Apna App

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 84 | franchise/networkReg.tsx:311 | Network reg › Entity type | C | `franchiseEntityTypes` | keep enum (codesLocked): z.enum netreg/routes.ts:52, mongoose enum netreg/model.ts:122 | `ENTITY_DOCS` decides docs + GST (netreg/service.ts:37) |
| 85 | networkReg.tsx:341 | Network reg › State | B→A | `states` | none (free string, `str(60)` netreg/routes.ts:55) | |
| 86 | networkReg.tsx:346 | Network reg › District | B→A | `districts` | none (free string, `str(60)` netreg/routes.ts:55) | `districtsOf` returns cities (bug) |
| 87 | networkReg.tsx:360 | Network reg › Bank name | B→A | `banks` | none (free string, `str(100)` netreg/routes.ts:56) | FE `BANK_NAMES` (src/pages/franchise/network/model.ts:39) |
| 88 | networkReg.tsx:415 | Network reg › Reporting manager | R | — (record lookup) | none | mock `MANAGERS`; should be employee lookup |
| 89 | networkReg.tsx:420 | Network reg › Assigned team | B | `crmTeams` | none (free string, `str(100)` netreg/routes.ts:58; franchises/routes.ts:46 `max(100)`) | FE `TEAMS` src/pages/franchise/network/model.ts:38 |
| 90 | networkReg.tsx:464 | Network reg › Parent type | C | `networkParentKinds` | keep enum (codesLocked): netreg/routes.ts:59, netreg/model.ts:126, franchises/model.ts:93 | options filtered per tier (`PARENT_KINDS[tier]`); labels from `PARENT_KIND_LABEL` |
| 91 | networkReg.tsx:470 | Network reg › Parent | R | — (record lookup) | none | |
| 92 | franchise/NetworkOnboarding.tsx:353 | Onboarding › Tier | C | `networkTiers` | keep enum (codesLocked): netreg/routes.ts:141/145, netreg/model.ts:135 | Pills show `TIER_SHORT` (SMF/MF/FR) |
| 93 | NetworkOnboarding.tsx:360 | Onboarding › Entity type | C | `franchiseEntityTypes` | keep enum (as #84) | |
| 94 | NetworkOnboarding.tsx:363 | Onboarding › State | B→A | `states` | none (free string) | |
| 95 | NetworkOnboarding.tsx:373 | Onboarding › District | B→A | `districts` | none (free string) | `districtsOf` bug |
| 96 | NetworkOnboarding.tsx:382 | Onboarding › Parent mapping | C | `networkParentKinds` | keep enum (as #90) | |
| 97 | franchise/NetworkProfile.tsx:389 | Profile › New entity type | C | `franchiseEntityTypes` | keep enum (codesLocked): franchises/requests.ts:190, mongoose franchises/requests.ts:71-72 | |
| 98 | NetworkProfile.tsx:578 | Profile › New parent type + parent | C | `networkParentKinds` (+ — (record lookup) for parent) | keep enum franchises/requests.ts:189 | |
| 99 | NetworkProfile.tsx:1034 | Profile › New status | C | `networkStatuses` | keep enum (codesLocked): franchises/routes.ts:133, mongoose franchises/model.ts:112 | options = `MANAGED_STATUSES` subset + `STATUS_FLOW` (franchises/service.ts:143) |
| 100 | franchise/FranchiseRecord.tsx:750 | Record › State | B→A | `states` | none (free string, franchises/routes.ts:37) | |
| 101 | FranchiseRecord.tsx:832 | Record › New status | C | `networkStatuses` | keep enum (as #99) | |
| 102 | franchise/Kyc.tsx:912 | KYC details › Entity type | B | `franchiseEntityTypes` | none (free string, onboarding/routes.ts:106/121 `max(40)`) | local list Kyc.tsx:841 has 'HUF', 'Other' which are NOT in the fixed list — decide before wiring |
| 103 | franchise/KycUpload.tsx:216 | KYC upload › Entity type | B | `franchiseEntityTypes` | none (free string, onboarding/routes.ts:106) | local 5-value list KycUpload.tsx:20 |
| 104 | KycUpload.tsx:195 | KYC upload › Franchise | R | — (record lookup) | none | |
| 105 | franchise/ApnaApp.tsx:528 | Apna App › Shared status | C | `apnaAppSharedStatuses` | keep enum (codesLocked): apnaapp/routes.ts:51, apnaapp/model.ts:47 | sites/flow.ts:72 + projects/service.ts:412 compare 'Shared' |
| 106 | franchise/StartInstallation.tsx:76/82 | Start installation › Project / CRM executive | R | — (record lookup) | none | |
| 107 | franchise/ExitNew.tsx:172 | Exit › Tier | C | `networkTiers` | none (exits.tier is free String, transfers/model.ts:109) | |
| 108 | ExitNew.tsx:175 / :223 | Exit › Party / receiving party | R | — (record lookup) | none | |
| 109 | ExitNew.tsx:209 | Exit › Hand over to | C | `networkParentKinds` | keep enum (codesLocked): transfers/routes.ts:90, transfers/model.ts:45 | `HANDOVER_KINDS(tier)` subset |
| 110 | franchise/TransferNew.tsx:276 | Transfer › Transfer type | C | `transferTypes` | keep enum (codesLocked): transfers/routes.ts:35, transfers/model.ts:51 | `TYPE_RULES` |
| 111 | TransferNew.tsx:325 | Transfer › Transfer scope | C | `transferScopes` | keep enum (codesLocked): transfers/routes.ts:37, transfers/model.ts:59 | |
| 112 | TransferNew.tsx:301-387 | Transfer › Subject / MFs / sites / new parent | R | — (record lookup) | none (new parent kind: transfers/routes.ts:38 keep enum) | |

#### 3.5 Closure

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 113 | closure/SiteClosure.tsx:255 | New closure › Closure reason | B* | `closureReasons` | replace z.enum at closure/routes.ts:89 and :97 with zMaster('closureReasons'); no mongoose enum (closure/model.ts:127 `reason: String`); serve from master in `/site-closures/meta` (closure/service.ts:30) | 'Other' locked (closure/service.ts:70,104; SiteClosure.tsx:210,264) |
| 114 | closure/ClosureRecord.tsx:380 | FNF › Outstanding head | B* | `fnfOutstandingHeads` | replace `line(OUTSTANDING_HEADS)` z.enum at closure/routes.ts:145-146 with zMaster('fnfOutstandingHeads'); no mongoose enum (closure/model.ts:114 `head: String`); meta at closure/service.ts:30 | 'ALF outstanding' locked (system lines, closure/service.ts:292) |
| 115 | ClosureRecord.tsx:381 | FNF › Deduction head | B | `fnfDeductionHeads` | replace `line(DEDUCTION_HEADS)` z.enum at closure/routes.ts:145-146 with zMaster('fnfDeductionHeads'); no mongoose enum (closure/model.ts:114) | |
| 116 | ClosureRecord.tsx:411 | FNF payment › Payment mode | C | `closureFnfPaymentModes` | keep enum (codesLocked): closure/routes.ts:149, mongoose closure/model.ts:149 | 'Nil' + `UTR_MODES` logic (closure/service.ts:344-349; ClosureRecord.tsx:395,411) |
| 117 | ClosureRecord.tsx:329 | Cheque return › Courier | A | `couriers` | none (free string) | owned elsewhere (dak courier master) |
| 118 | ClosureRecord.tsx:91 | Cheque return › Pick cheques | R | — (record lookup) | none | |

#### Filters (§13 Franchise)

- `franchise/Applications.tsx:151` status → none (workflow `APP_STATUSES`, stays code); `:160` applicant type → `applicationCategories`
- `franchise/ApplicationDocs.tsx:92` document group → none (fixed UI grouping `GROUPS`)
- `franchise/ApnaApp.tsx:229-233` site / ATM / location / franchise / master → none (values from records)
- `franchise/Employees.tsx:104-133` → `departments`, org units, `designations` (owned elsewhere)
- `franchise/ExitList.tsx:121-138` tier → `networkTiers`; hand-over → `networkParentKinds`; view tab → none (`EXIT_STATUSES`)
- `franchise/FranchiseList.tsx:254-287` tier → `networkTiers`; state → `states`; status → `networkStatuses`; KYC → none (`KYC_STATUSES`)
- `franchise/Hierarchy.tsx:247` status → `networkStatuses`
- `franchise/Kyc.tsx:139` status tab → none (`KYC_CASE_STATUSES`); `:148` region → none (values from records)
- `franchise/NetworkApprovals.tsx:204` tier → `networkTiers`
- `franchise/NetworkDashboard.tsx:233-269` status → `networkStatuses`; state → `states`; scope → none (records)
- `franchise/NetworkOnboarding.tsx:138-151` tier → `networkTiers`; method / stage → none (`NETREG_METHODS` / `NETREG_STAGES`)
- `franchise/TransferHistory.tsx:154-170` type → `transferTypes`; scope → `transferScopes`; status → none (`TRANSFER_STATUSES`)
- `franchise/TransferList.tsx:127-144` type → `transferTypes`; scope → `transferScopes`; view tab → none
- `closure/SiteClosure.tsx:140` status → none (`CLOSURE_STATUSES`)

#### §4 Projects (sites, installation, TIS, progress)

FE paths are under `dd-fe/v2/src/modules/sites/`; BE paths under `dd-be/src/modules/`.

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | SiteCreate.tsx:182 | Add site › Franchise | R | — (record lookup) | none | |
| 2 | SiteCreate.tsx:198 | Add site › Project type | A | `projectTypes` (existing) | none (free string, sites/routes.ts:35) | already wired |
| 3 | SiteCreate.tsx:204 | Add site › Plan | A | `plans` (existing) | none (free string) | already wired |
| 4 | SiteCreate.tsx:210 | Add site › Site type (funding model) | C (UI A) | `siteTypes` (existing, codes locked) | keep enum (codesLocked) — sites/routes.ts:37 | disable Add for this key; 11+ BE branches |
| 5 | SiteCreate.tsx:216 | Add site › ATM machine type | A (B\*) | `machineTypes` (existing) | none (free string, sites/routes.ts:38) | seed lock 'CRM' (eod/monthly.ts:94,168) |
| 6 | SiteCreate.tsx:231 | Add site › State | B→A | `states` (existing) | none (free string, sites/routes.ts:42) | |
| 7 | SiteCreate.tsx:237 | Add site › District | B→A | `districts` (existing) | none (free string, sites/routes.ts:43) | `districtsOf` returns cities today |
| 8 | TabDetails.tsx:128 | Edit › Project type | A | `projectTypes` | none (free string) | |
| 9 | TabDetails.tsx:134 | Edit › Plan | A | `plans` | none (free string) | |
| 10 | TabDetails.tsx:140 | Edit › Funding model | C | `siteTypes` (codes locked) | keep enum (codesLocked) — sites/routes.ts:37 | as #4 |
| 11 | TabDetails.tsx:146 | Edit › Machine type | A | `machineTypes` | none (free string) | as #5 |
| 12 | TabDetails.tsx:158 | Edit › State | B→A | `states` | none (free string) | |
| 13 | hub/AccountMapping.tsx:216 | Account mapping › Account / settlement type | A / codes C | `settlementTypes` (existing, codes WLA/AXIS/ICICI locked) | none (free string, sites/routes.ts:164) | codes checked AccountMapping.tsx:221, cbr/engine.ts:65, finance/iciciSr/index.ts:56 |
| 14 | TabAccount.tsx:287 | Map account › Account type | A | `settlementTypes` | none (free string, sites/routes.ts:164) | as #13 |
| 15 | TabAccount.tsx:339 | Settlement status change › New status | C | `siteSettlementStatuses` | keep enum (codesLocked) — sites/routes.ts:174; sites/model.ts:119,152 | maker-checker sites/service.ts:182 |
| 16 | TabAccount.tsx:164 | Settlement cell (local mode) › Status | C | `siteSettlementStatuses` | keep enum (codesLocked) | |
| 17 | hub/EngineerMapping.tsx:129 | Assign › Engineer | R | — (record lookup) | none | hard-coded `ENGINEERS` mock |
| 18 | hub/EngineerMapping.tsx:143 | Assign › Engineer type | A | `engineerTypes` (existing) | none (free string, sites/routes.ts:192) | |
| 19 | TabPeople.tsx:177 | Assign engineer › Engineer type | B→A | `engineerTypes` | none (free string) | today derived from `ENGINEERS` mock |
| 20 | TabPeople.tsx:186 | Assign › Engineer / RM | R | — (record lookup) | none | mocks |
| 21 | hub/ManagerMapping.tsx:156 | Map › Manager | R | — (record lookup) | none | `MANAGERS` mock |
| 22 | hub/StaffMapping.tsx:282 | Change › New mapping type | C | `staffMappingParentKinds` | keep enum (codesLocked) — franchises/model.ts:93, franchises/requests.ts:189, franchises/routes.ts:33 | FE `ALLOWED[tier]` (StaffMapping.tsx:25) still filters per tier; FE/BE disagree on allowed parents. Label 'Company' = 'Direct Company' |
| 23 | hub/StaffMapping.tsx:294 | Change › New parent | R | — (record lookup) | none | |
| 24 | TabProgress.tsx:115 | Step › Status | C | `siteStepStatuses` | keep enum (codesLocked) — sites/routes.ts:225; sites/model.ts:168 | sites/service.ts:335, projects/service.ts:98 |
| 25 | TabProgress.tsx:142 | Step › Assigned to | R | — (record lookup) | none | `DEPT_USERS` mock |
| 26 | TabProject.tsx:255 | Edit project › Site category | B | `rbiCategories` (franchise section) | replace z.enum at projects/routes.ts:98 with zMaster('rbiCategories') (projects/model.ts:36 has no mongoose enum) | projects stores 'Semi-Urban' (hyphen); §14.2 lists 'Semi Urban' — rbiCategories seed must include 'Semi-Urban' |
| 27 | TabProject.tsx:311 | Change ownership › Field | C | `projectOwnershipFields` | keep enum (codesLocked) — projects/routes.ts:101; projects/model.ts:44 | |
| 28 | TabProject.tsx:321 | Change ownership › New executive | R | — (record lookup) | none | `/installations/executives` |
| 29 | TabTis.tsx:110 | TIS › Created by | A (B\*) | `tisCreatedBy` (existing, OTHER locked) | none (free string, sites/routes.ts:210) | OTHER reveals name field (TabTis.tsx:20) |
| 30 | TabTis.tsx:135 | TIS › Site model | C | `tisSiteModels` | keep enum (codesLocked) — sites/routes.ts:211; sites/model.ts:164 | `tisWorksFor` sites/model.ts:52 |
| 31 | TabTis.tsx:153 | TIS works › Work status | C | `tisWorkStatuses` | keep enum (codesLocked) — sites/routes.ts:214 | stored under dynamic `tis.works.<key>.status` (no usage source) |
| 32 | Lifecycle.tsx:146 | Ops takeover › Checklist (checkboxes) | C | `siteHandoverChecks` | keep keys (codesLocked) — sites/routes.ts:138 (z.record); sites/model.ts:35 `HANDOVER_CHECKS` | labels only; FE CHECKS Lifecycle.tsx:91 |
| 33 | installation/InstallationRecord.tsx:269 | Start › Project executive | R | — (record lookup) | none | |
| 34 | installation/InstallationRecord.tsx:275 | Start › CRM executive | R | — (record lookup) | none | |
| 35 | installation/InstallationRecord.tsx:583 | Stage 4 › ATM machine make | B | `machineTypes` (existing) | none (free string; stored in equipment entry value, copied to `sites.modelNo`) | `ATM_MAKES` :530 seeds into machineTypes (Hitachi, Diebold Nixdorf, Hyosung, Other added; CRM label 'CRM (Cash Recycler Machine)') |
| 36 | installation/InstallationRecord.tsx:588 | Stage 3/4 › Checklist item status | A (B\*) | — (installation checklists, existing admin) | none | `DONE_STATUSES`/`NA_STATUSES` projects/model.ts:102,107 |
| 37 | installation/InstallationRecord.tsx:691 | Stage 5 › Tech live | C | `installationLiveStatuses` | keep enum (codesLocked) — projects/routes.ts:206 | |
| 38 | installation/InstallationRecord.tsx:700 | Stage 5 › Cash live | C | `installationLiveStatuses` | keep enum (codesLocked) — projects/routes.ts:206 | |
| 39 | installation/InstallationRecord.tsx:1042 | Reassign › Role | C | `installationReassignRoles` | keep enum (codesLocked) — projects/routes.ts:251 | value = field name, label = role name |
| 40 | installation/InstallationRecord.tsx:1048 | Reassign › New assignee | R | — (record lookup) | none | |

#### §8 HR (employee onboarding, HRMS, tasks)

FE paths are under `dd-fe/v2/src/modules/` (`@/` = `dd-fe/src/`); BE paths under `dd-be/src/modules/`.

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | franchise/EmployeeForm.tsx:370 | Onboard › Onboard as | C | `employeeJobTypes` | keep enum (codesLocked) — onboarding/routes.ts:146; onboarding/model.ts:152 | |
| 2 | franchise/EmployeeForm.tsx:396 | Onboard › Send notification? | C | — (boolean) | none | |
| 3 | franchise/EmployeeForm.tsx:410 | Onboard › Employee status | C | `employeeOnboardingStatuses` | keep enum (codesLocked) — onboarding/model.ts:124,157; onboarding/routes.ts:177 | Active creates the employee |
| 4 | franchise/EmployeeForm.tsx:445 | Personal › Gender | B | `genders` | none (free string, in `profile`) | |
| 5 | franchise/EmployeeForm.tsx:459 | Personal › Marital status | B | `maritalStatuses` | none (free string, in `profile`) | employee stores 'Unmarried', applications store 'Single': both seeded |
| 6 | franchise/EmployeeForm.tsx:464 | Personal › Nationality | B | `nationalities` | none (free string, in `profile`) | |
| 7 | franchise/EmployeeForm.tsx:469 | Personal › Blood group | B | `bloodGroups` | none (free string, in `profile`) | |
| 8 | franchise/EmployeeForm.tsx:522 | Address › State | B→A | `states` (existing) | none (free string, in `profile`) | local `STATES` (8) at :61 |
| 9 | franchise/EmployeeForm.tsx:547 | Employment › Designation | B | `designations` | none (free string, onboarding/routes.ts:152 max(80); employees/routes.ts:17) | |
| 10 | franchise/EmployeeForm.tsx:552 | Employment › Department | B | `departments` | none (free string, onboarding/routes.ts:151 max(80); employees/routes.ts:18) | optional: validate with zMaster('departments') at both lines |
| 11 | franchise/EmployeeForm.tsx:557 | Employment › Functional role | B | `functionalRoles` | none (free string, in `profile`) | |
| 12 | franchise/EmployeeForm.tsx:562 | Employment › Organization unit | B→R | — (record lookup) | none | setupcfg OrgUnit records |
| 13 | franchise/EmployeeForm.tsx:567 | Employment › Project | B | `employeeProjects` | none (free string, onboarding/routes.ts:154 max(100)) | |
| 14 | franchise/EmployeeForm.tsx:572 | Employment › Reporting manager | R | — (record lookup) | none | hard-coded `REPORTING_MANAGERS`; must become an employee picker |
| 15 | franchise/EmployeeForm.tsx:577 | Employment › Job type | C | `employeeJobTypes` | keep enum (codesLocked) | same list as #1 |
| 16 | franchise/EmployeeForm.tsx:580 | Employment › Vendor name | B→A | `vendors` (existing) | none (free string, in `profile`) | 'Direct Payroll' reserved (vendors owner) |
| 17 | franchise/EmployeeForm.tsx:588 | Employment › Salary booked under project | B | `employeeProjects` | none (free string, in `profile`) | |
| 18 | franchise/EmployeeForm.tsx:605 | Employment › Geo-fencing name | B | `geoFences` | none (free string, in `profile`) | |
| 19 | franchise/EmployeeForm.tsx:625 | Employment › Skills (chips) | B | `skills` | none (free string array, in `profile`) | |
| 20 | franchise/employeeForm/parts.tsx:179 | Education › Course type | B | `courseTypes` | none (free string, in `profile.education[]`) | |
| 21 | franchise/employeeForm/parts.tsx:744 | Bank › Bank name | B→A | `banks` (existing) | none (free string, in `profile`) | |
| 22 | franchise/employeeForm/parts.tsx:771 | Bank › Account type | B | `bankAccountTypes` (other owner) | none (free string, in `profile`) | |
| 23 | franchise/employeeForm/parts.tsx:776 | Bank › Cheque facility | B | `chequeFacility` | none (free string, in `profile`) | Available / Not Available; may also be defined by another owner — dedupe |
| 24 | franchise/employeeForm/parts.tsx:787 | Bank › Salary payout mode | B | `paymentModes` (other owner) | none (free string, in `profile`) | |
| 25 | people/hrms/Attendance.tsx:293 | Attendance › Status | C | `hrmsAttendanceStatuses` | keep enum (codesLocked) — hrms/routes.ts:46; hrms/model.ts:38 | leave.ts:196 |
| 26 | people/hrms/Leave.tsx:421 | Apply leave › Leave type | C | `hrmsLeaveTypes` | keep enum (codesLocked) — hrms/routes.ts:111; hrms/leave.ts:53 | `LEAVE_ENTITLEMENT` keyed by type |
| 27 | people/hrms/Leave.tsx:507 | Regularise › Requested status | C | `hrmsRegularisationStatuses` | keep enum (codesLocked) — hrms/routes.ts:149; hrms/leave.ts:102 | |
| 28 | people/hrms/ExpenseForm.tsx:205 | Claim › Claim type (segmented) | C | `hrmsExpenseSegments` | keep enum (codesLocked) — hrms/routes.ts:80; hrms/model.ts:83 | |
| 29 | people/hrms/ExpenseForm.tsx:332 | Claim line › Travel mode | B | `travelModes` | none (free string, hrms/routes.ts:51 max(40); hrms/model.ts:92) | FE default = first value (ExpenseForm.tsx:32) |
| 30 | people/hrms/ExpenseForm.tsx:340 | Claim line › Expense head | A | — (HRMS expense heads, existing admin) | none | enforced active hrms/heads.ts:205 |
| 31 | people/hrms/ExpenseForm.tsx:353 | Claim line › Payment mode | B | `paymentModes` (other owner) | replace z.enum at hrms/routes.ts:51 with zMaster('paymentModes') + drop mongoose enum at hrms/model.ts:92 | owner of paymentModes to confirm |
| 32 | people/hrms/ExpenseMaster.tsx:199 | Expense head › Category | B | `expenseHeadCategories` | replace z.enum at hrms/routes.ts:92 (and filter :93) with zMaster('expenseHeadCategories') + drop mongoose enum at hrms/heads.ts:39 | 'Other' locked (mongoose default) |
| 33 | people/hrms/ExpenseMaster.tsx:206 | Expense head › Applies to | C | `hrmsExpenseHeadApplicability` | keep enum (codesLocked) — hrms/routes.ts:92; hrms/heads.ts:44 | segment mapping |
| 34 | people/tasks/TaskCreate.tsx:171 | Create task › Priority | C | `taskPriorities` | keep enum (codesLocked) — tasks/routes.ts:53; tasks/model.ts:51 | risk score |
| 35 | people/tasks/TaskCreate.tsx:178 | Create task › Department | B | `departments` | replace z.enum at tasks/routes.ts:53 (and list filter :17) with zMaster('departments') + drop mongoose enum at tasks/model.ts:53 | tasks/service.ts:367 builds the command-center grid from `DEPTS`: read the active master instead; default 'Verification' (locked) |
| 36 | people/tasks/TaskCreate.tsx:185 | Create task › Kind | C | `taskKinds` | keep enum (codesLocked) — tasks/routes.ts:55; tasks/model.ts:55 | Ad-hoc needs approval |
| 37 | people/tasks/TaskCreate.tsx:209 | Create task › Due in (chips) | B | — (UI preset) | none | `PRESETS` hours, keep in code |
| 38 | people/tasks/QuickCreateDialog.tsx:95 | Quick task › Priority | C | `taskPriorities` | keep enum (codesLocked) — tasks/routes.ts:53 | |
| 39 | people/tasks/QuickCreateDialog.tsx:102 | Quick task › Kind | C | `taskKinds` | keep enum (codesLocked) — tasks/routes.ts:55 | |
| 40 | people/tasks/QuickCreateDialog.tsx:109 | Quick task › Department | B | `departments` | same as #35 (tasks/routes.ts:53, tasks/model.ts:53) | |
| 41-43 | TaskCreate.tsx:198-236, QuickCreateDialog.tsx:80, TaskList.tsx:491, RebalanceDialog, TaskRecord | Tasks › Assignee / reviewer / approver / parent / reassign / mention | R | — (record lookup) | none | grouped |

Cross-section fields reading HR keys (owned here, listed in §2.1 / §3.2):
- `departments`: people/broadcast/BroadcastCompose.tsx:302 (broadcast audience, free array broadcast/routes.ts:17), people/push/PushNotifications.tsx:391 (free array broadcast/routes.ts:80), people/email/ComposeDialog.tsx:255 (free string mail/routes.ts:45). No BE change. Broadcast matches values against `Employee.department` (broadcast/service.ts:26) and push builds topics from them: renames must stay label-only.
- `designations`: people/push/PushNotifications.tsx:401 (free array broadcast/routes.ts:80).
- `genders`, `maritalStatuses`, `qualifications`: franchise/wizard/masterSteps.tsx:118, :119, :122 (stored in `onboarding_applications.form`, free).

#### Filters (§13)

Projects
- hub/AccountMapping.tsx:139 Account type → `settlementTypes`; :140 Mapping → UI-local (mapped / not mapped); :141 Settlement → `siteSettlementStatuses`; :302 Type → `settlementTypes`
- hub/AuditLog.tsx:62-63 Entity / User → derived from rows (no master)
- hub/Categories.tsx:222 Status → active / inactive (no master)
- hub/EngineerMapping.tsx:210, :296 Type → `engineerTypes` (replace hard-coded ATM/UPS/Network); :260 State → `states`; :261 Step status → `siteStepStatuses`
- hub/LegalTracking.tsx:130-134 Franchise → R; Document / Upload / Verification / Final status → fixed code lists `LEGAL_DOCS`/`LEGAL_UPLOAD`/`LEGAL_VERIFICATION`/`LEGAL_FINAL` (sites/model.ts:5-9; no master)
- hub/ManagerMapping.tsx:97 Manager → R; :98, :229, :262 Department → derived from `MANAGERS` mock (no master)
- hub/MasterOverview.tsx:243, :410, :610 Department → sitemeta `DEPARTMENTS` (Project / Legal / Finance / Operations / Technical, fixed: sites/routes.ts:74); :244 Status → `siteStepStatuses`; :245 user → R; :246, :467 age / band → UI-local; :468 Confidence, :609 Priority → UI-local
- hub/StaffMapping.tsx:173 Tier → fixed tiers (no master); :174, :468 Mapping type → `staffMappingParentKinds`; :175, :412, :467 approval / records → UI-local
- hub/TisRegister.tsx:79 Status → derived (Open / Closed / Not created); :80 Created by → `tisCreatedBy`; :81 State → `states`
- installation/InstallationList.tsx:156, :264-281 Franchise / executive → R; Workflow status → `INSTALL_STATUSES` (fixed, no master); Stage → `STAGES` (fixed); Admin approval → fixed
- Lifecycle.tsx:68-70 Franchise → R; Department (open tasks) → UI-local `DEPTS` Lifecycle.tsx:35 (no master); View → UI-local
- ProjectsInsights.tsx:102, :136 period → UI-local
- ProjectsList.tsx:178 lifecycle → `LIFECYCLES` (fixed); :196 pending → `PENDING_CATEGORIES` (fixed); :346 fr / mf / smf / exec → R, state → `states`, model → `siteTypes`; :381 stage, :401 aging → UI-local
- SitesList.tsx:266 status tabs → fixed; :370 column filters → per column (`states`, `siteTypes`, `machineTypes`, `projectTypes`, `plans` …)
- TabActivity.tsx:100, :106 source / action → derived from rows
- TabReport.tsx:139 module → derived from rows

HR
- people/hrms/Attendance.tsx:152 Status → `hrmsAttendanceStatuses`; :162 Shift → UI-local `SHIFTS` (stored as free text `hrms_attendance.shift`, no master)
- people/hrms/ExpenseMaster.tsx:55 Category → `expenseHeadCategories`
- people/hrms/Expenses.tsx:161-196 Status → claim statuses (fixed `CLAIM_STATUSES`, no master); Claim type → `hrmsExpenseSegments`; Approval stage → fixed `APPROVAL_STAGES`; Source → fixed `EXPENSE_SOURCES`; :368 Employee type → `hrmsExpenseSegments`; :376 Expense head → HRMS expense heads (existing A); :382 Claim status → fixed
- people/hrms/Leave.tsx:244 Status → fixed `REQUEST_STATUSES`; :253 Leave type → `hrmsLeaveTypes`
- people/tasks/CommandCenter.tsx:136 Period → UI-local; :143 Department → `departments`; :151 Region → `taskRegions`
- people/tasks/TaskList.tsx:237 View → UI-local; :245 Priority → `taskPriorities`; :252 Status → `taskStatuses`; :261 Department → `departments`; :267 Region → `taskRegions`; :273 Kind → `taskKinds`; :280 Due → UI-local; :288 Sort → UI-local

### §5 Operations — wiring checklist

FE paths are relative to `dd-fe/v2/src/modules/` (`mobile/...` = `dd-fe/v2/src/mobile/...`). BE paths are relative to `dd-be/src/modules/`. Defs: `dd-be/src/modules/masters/defs/operations.ts`.

#### 5.1 ALF, forecast, calling, cash, CBR, funding change

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | operations/FundingChangePanel.tsx:425 | Funding change › New funding model | C | `siteTypes` (existing, codes locked) | keep enum (codesLocked) sites/fundingChange.ts:175 | FFM/SF/BM/CRA decides CBR vs Cash Loading |
| 2 | operations/shared.tsx:202 | Ack block › Ack language | C | `opsAckLanguages` | keep enum (codesLocked) cbr/shared.ts:30 (zod) + cbr/shared.ts:39 (mongoose) | ACK_TEXT keyed by language |
| 3 | operations/alf/AlfForm.tsx:125 | ALF request › Franchise | R | — (record lookup) | none | |
| 4 | operations/alf/AlfForm.tsx:183 | ALF request › Purpose | B | `alfPurposes` | replace z.enum at alf/routes.ts:13 with zMaster('alfPurposes'); no mongoose enum (alf/model.ts:52 is String); /meta at alf/routes.ts:26 should read the master | 'Other' locked per §14 but no code compares it |
| 5 | operations/alf/AlfForecastSheet.tsx:332 | ALF forecast › ALF type | C | `alfForecastTypes` | keep enum (codesLocked) forecast/routes.ts:22 + forecast/model.ts:85 | ALF_MAX_DAYS forecast/model.ts:52 |
| 6 | operations/alf/AlfForecastSheet.tsx:340 | ALF forecast › Requested to | B | `alfRequestedTo` | replace z.enum at forecast/routes.ts:23 with zMaster('alfRequestedTo') + drop mongoose enum at forecast/model.ts:87 | email subject only (forecast/service.ts:223) |
| 7 | operations/alf/AlfRegister.tsx:572 | Recovery › Type | C | `alfRecoveryModes` | keep enum (codesLocked) alf/routes.ts:59 + alf/model.ts:60 | |
| 8 | operations/alf/AlfRegister.tsx:584 | Recovery › Against CL record | R | — (record lookup) | none | |
| 9 | operations/business/AlfForecast.tsx:387 | Older ALF forecast › ALF type | C | `alfForecastTypes` | keep enum (codesLocked) forecast/routes.ts:22 | FE offers Monthly/Weekly only (drift vs #5 Weekend) |
| 10 | operations/business/BmCashForecast.tsx:401 | Cash forecast › CRA feasibility | B→A | `craAgencies` (existing) | replace z.enum(CRA_OPTIONS) at forecast/routes.ts:14 with zMaster('craAgencies'); no mongoose enum (forecast/model.ts:37 String) | short codes CMS/SIS/Writer/Brinks/Other differ from category names; map |
| 11 | operations/business/common.tsx:80 | Cash forecast › Forecast kind | C | `cashForecastKinds` | keep enum (codesLocked) forecast/routes.ts:14 + forecast/model.ts:36 | FE 'ALF' tab is navigation only, not seeded |
| 12 | operations/business/SiteExpenses.tsx:354 | BM site expense › Expense category | C | `bmExpenseHeads` | keep enum (codesLocked) payout/business/routes.ts:80 + payout/business/model.ts:148 | MANDATORY_HEADS / Rent skip; may overlap a finance def |
| 13 | operations/business/SiteExpenses.tsx:363 | BM site expense › Payment mode | B | `paymentModes` (finance) | none today (mode not sent on create) | FE 'NEFT / RTGS' not in BE enum |
| 14 | operations/calling/CallingModule.tsx:499 | Add ATM to calling › Purpose / topic | B | `callPurposes` | replace z.enum at calling/routes.ts:169, :205 (and filter :86) with zMaster('callPurposes') + drop mongoose enum at calling/model.ts:55 | |
| 15 | operations/calling/CallingModule.tsx:521 | Add ATM › Site type | C | `siteTypes` (existing, codes locked; FFM/SF subset) | keep enum (codesLocked) calling/routes.ts:173 + calling/model.ts:52 | |
| 16 | operations/calling/CallingModule.tsx:319 | Row edit › Site type | C | `siteTypes` (existing) | keep enum (codesLocked) calling/routes.ts:173 | |
| 17 | operations/calling/CallingModule.tsx:337 | Row edit › Call status | C | `callStatuses` | keep enum (codesLocked) calling/routes.ts:174, :201 + calling/model.ts:56 | tiles aggregate by status |
| 18 | operations/cash/CashForm.tsx:262 | CBR / cash loading › Box type | C | `cashBoxTypes` | keep enum (codesLocked) cbr/routesFactory.ts:32 + cbr/schema.ts:112 | FE labels "… Based" |
| 19 | operations/cash/CashForm.tsx:269 | CBR / cash loading › CRA / MF name | B→A | `craAgencies` (existing) | none (free string cbr/routesFactory.ts:26); optionally add zMaster('craAgencies') | 'FR' = self-loading |
| 20 | operations/cash/CashRecord.tsx:421 | Correction › Field | C | — (field keys, keep in code) | keep enum (CORRECTABLE) | not an option list |
| 21 | operations/cash/CashRegister.tsx:565 | Summary › Funding model | C | `cashKinds` | keep enum (codesLocked) cbr/schema.ts:95 | |
| 22 | operations/cash/CashOverview.tsx:441 | SF checklist › Machine type | B→A | `machineTypes` (existing) | none (no BE) | local only |
| 23 | operations/cash/CashOverview.tsx:469 | SF checklist › Status | B | `opsChecklistStatuses` | none (no BE) | local only |
| 24 | operations/cash/CashOverview.tsx:383 | SF checklist row edit › Status | B | `opsChecklistStatuses` | none (no BE) | local only |
| 25 | operations/cbr/EodSummary.tsx:284 | Counter clear › ATM ID | R | — (record lookup) | none | |

#### 5.2 EOD, HAMP, RP rolls, WLA, TDS, indent, ops intel

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 26 | operations/eod/EodForm.tsx:224 | New CRM EOD › Purpose | C | `eodPurposes` | keep enum (codesLocked) eod/routes.ts:31 + eod/model.ts:157 | CASH_AUDIT_PURPOSES decides type |
| 27 | operations/eod/EodForm.tsx:233 | New EOD › Cash audit reason | B\* | `eodAuditReasons` | replace z.enum at eod/routes.ts:32 with zMaster('eodAuditReasons') + replace includes-check at eod/service.ts:512; no mongoose enum (eod/model.ts String) | locked 'Random audit' (mobile/screens/eod/NewEod.tsx:24, Lists.tsx:27) and 'Other operational requirement / dispute' (startsWith('Other') eod/service.ts:123, :513; EodForm.tsx:240) |
| 28 | operations/eod/EodForm.tsx:311 | New EOD › Site type | C | `siteTypes` (existing) | keep enum (codesLocked) | ledger choice |
| 29 | operations/eod/EodRecord.tsx:482 | Correction › EOD category | B | `eodCategories` | replace z.enum at eod/routes.ts:32, :197 with zMaster('eodCategories') + replace includes-check at eod/service.ts:509; no mongoose enum | |
| 30 | operations/eod/EodRecord.tsx:482 | Correction › Audit reason | B\* | `eodAuditReasons` | replace z.enum at eod/routes.ts:197 with zMaster('eodAuditReasons') | as #27 |
| 31 | operations/eod/common.tsx:74 | Mark EOD done › ATM | R | — (record lookup) | none | |
| 32 | operations/eod/MonthlyEod.tsx:972 | Monthly EOD › Funding type | C | `eodMonthlyFundTypes` | keep enum (codesLocked) eod/routes.ts:84 (machineType) | derived funding × machine |
| 33 | operations/eod/MonthlyEod.tsx:994 | Monthly EOD › Month & year | C | — (calendar, keep in code) | keep zMonth | hard-coded 5 months; should be generated |
| 34 | operations/eod/MonthlyEod.tsx:614 | Correct value › Field | C | — (field keys, keep in code) | keep enum | |
| 35 | operations/eod/MonthlyEod.tsx:146 | Monthly EOD › FFM / SF toggle | C | `siteTypes` (existing) | none | view toggle |
| 36 | operations/hamp/HampReport.tsx:151 | HAMP › ATM / CRM tab | C | `hampMachineTypes` | keep enum (codesLocked) opsintel/routes.ts:283 + opsintel/model.ts:91 | |
| 37 | operations/hamp/HampReport.tsx:395 | Add HAMP row › Status | B\* | `opsChecklistStatuses` | none (free string opsintel/routes.ts:283); optionally zMaster; /hamp statuses at opsintel/routes.ts:281 should read the master | 'Hamp Updated' locked (KPI HampReport.tsx:108) |
| 38 | operations/hamp/HampReport.tsx:276 | HAMP row edit › Status | B\* | `opsChecklistStatuses` | none (free string opsintel/routes.ts:295) | |
| 39 | operations/rprolls/RpRollsEntry.tsx:248 | RP roll › ATM | R | — (record lookup) | none | |
| 40 | operations/rprolls/RpRollsEntry.tsx:263 (+ RpRollsList.tsx:611) | RP roll / dispatch › Machine type | B→A | `machineTypes` (existing) | replace z.enum at opsintel/routes.ts:154, :231 (filter :176) with zMaster('machineTypes') + drop mongoose enum at opsintel/model.ts:62 | siteMachine() exact match opsintel/routes.ts:157 |
| 41 | operations/rprolls/RpRollsEntry.tsx:287 | RP roll › Hub location | B | `hubLocations` | none (free string opsintel/routes.ts:153, :231) | |
| 42 | operations/rprolls/RpRollsEntry.tsx:297 | RP roll › State | B→A | `states` (existing) | none (field never sent) | dead field; wire or drop |
| 43 | operations/rprolls/RpRollsEntry.tsx:313 (+ RpRollsList.tsx:603) | RP roll / dispatch › Logistics company | B→A | dak `courier` (existing) | none (free string opsintel/routes.ts:154) | RP_COURIERS suggestions opsintel/model.ts:10 |
| 44 | operations/rprolls/RpRollsEntry.tsx:325 (+ RpRollsList.tsx:606) | RP roll / dispatch › Status | C | `rpDeliveryStatuses` | keep enum (codesLocked) opsintel/routes.ts:155, :230 + opsintel/model.ts:66 | |
| 45 | operations/tds/TdsUpload.tsx:128 / operations/wla/WlaUpload.tsx:112 | Upload › Month | C | — (calendar, keep in code) | keep zMonth | |
| 46 | operations/tds/TdsUpload.tsx:113, operations/wla/WlaUpload.tsx:97, operations/txn/TxnEntry.tsx:154, operations/wlaindent/WlaIndent.tsx:396 | Upload / indent › ATM | R | — (record lookup) | none | 4 fields |
| 47 | operations/wlaindent/WlaIndent.tsx:404 | WLA indent › WLA | B | `wlaOperators` | none (free string wlaindent/routes.ts:171, :220); /options at wlaindent/routes.ts:84 should read the master | HPY locked (DEFAULT_WLA wlaindent/model.ts:12) |
| 48 | operations/intel/ComplaintMaster.tsx:71 | Complaint category (mock) › Department | C | `complaintDepartments` | keep enum (codesLocked) complaints/model.ts:165 | ESCALATION_MATRIX |
| 49 | operations/intel/ComplaintMaster.tsx:79 | same › Assignment team | C | `complaintAssignmentTeams` | none | |
| 50 | operations/intel/ComplaintMaster.tsx:94 | same › Default priority | C | `complaintPriorities` | keep enum (codesLocked) complaints/model.ts:156 | SLA hours |

#### 5.3 Complaints and disputes (`service/`)

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 51 | service/complaints/CreateComplaint.tsx:850 | Create › Reporting authority | C | `complaintReportingAuthorities` | keep enum (codesLocked) complaints/routes.ts:142 | channelFor; legacy authorities accepted (routes.ts:137) |
| 52 | service/complaints/CreateComplaint.tsx:873 | Create › Issue category / type | A | — (Complaint Type master, already dynamic) | none | |
| 53 | service/complaints/CreateComplaint.tsx:903 | Create › FLM status | C | — (boolean) | keep enum complaints/routes.ts:146 | Done / Not Done |
| 54 | service/complaints/CreateComplaint.tsx:922 | Create › Concerned department | C | `complaintDepartments` | keep enum (codesLocked) complaints/routes.ts:144 + complaints/model.ts:165 | |
| 55 | service/complaints/CreateComplaint.tsx:940 | Create › Complaint status | C | `complaintStatuses` | keep enum (codesLocked) complaints/model.ts:188 | Open / Close → Open / Closed |
| 56 | service/complaints/CreateComplaint.tsx:946 | Create › Assignment team | C | `complaintAssignmentTeams` | none (dropped by BE) | |
| 57 | service/complaints/dialogs.tsx:245 | Add action › Action type | C | `complaintActionTypes` | keep enum (codesLocked) complaints/routes.ts:252 | 8 FE labels → 6 kinds |
| 58 | service/complaints/dialogs.tsx:252 / :551 | Add action / Resolve › Sub-status | C | `complaintSubStatuses` | keep enum (codesLocked) complaints/routes.ts:252 | FE const (6) ⊂ BE (8) |
| 59 | service/complaints/dialogs.tsx:263 | Add action › ATM impact | C | `complaintImpacts` | keep enum (codesLocked) complaints/routes.ts:252 + complaints/model.ts:190 | downtime |
| 60 | service/complaints/dialogs.tsx:373 / :387 | Edit › Category / sub-category | A | — (Complaint Type master, already dynamic) | none | |
| 61 | service/complaints/dialogs.tsx:394 | Edit › Priority | C | `complaintPriorities` | keep enum (codesLocked) complaints/routes.ts:209 + complaints/model.ts:156 | SLA |
| 62 | service/complaints/dialogs.tsx:401 | Edit › Department | C | `complaintDepartments` | keep enum (codesLocked) complaints/routes.ts:209 | |
| 63 | service/complaints/dialogs.tsx:408 / :561 | Edit / Resolve › Component (replaced) | B | `atmComponents` | none (free string complaints/routes.ts:144, :209, :255) | DEFAULT_COMPONENT (complaints/model.ts:52) maps by index → switch to codes |
| 64 | service/complaints/dialogs.tsx:544 | Resolve › Outcome | C | `complaintOutcomes` | keep enum (codesLocked) complaints/routes.ts:255 | |
| 65 | service/complaints/CreateComplaint.tsx:701 / :718 | Submit draft › Authority / FLM | C | `complaintReportingAuthorities` / — (boolean) | keep enum complaints/routes.ts:174 | |
| 66 | service/complaints/record-dialogs.tsx:287 | Add dependency › Kind | C | `complaintDependencyKinds` | none (local) | |
| 67 | service/disputes/CbForm.tsx:271 | Chargeback › Funding type | C | `siteTypes` (existing; FFM/SF) | none | |
| 68 | service/disputes/CbForm.tsx:195 | Chargeback › Send status | C | `cbSendStatuses` | keep enum (codesLocked) disputes/chargeback.ts:161 | |
| 69 | service/disputes/CbForm.tsx:204 | Chargeback › Nature of incident | B\* | `cbNatureOfIncident` | none (free string disputes/chargeback.ts:155); /meta at disputes/chargeback.ts:88 should read the master | 'Chargeback Raised' (SF) locked; FE adds 2 extra values |
| 70 | service/disputes/CbForm.tsx:214 | Chargeback › Error description | B | `cbErrorDescriptions` | none (joined into `reason`) | |
| 71 | service/disputes/CbImport.tsx:190 / :236 | Import › Source | C | `cbImportSources` | keep enum (codesLocked) disputes/model.ts:169 | auto-detect |
| 72 | service/disputes/CbRecord.tsx:402 | Financial review › Decision | C | `cbReviewDecisions` | keep enum (codesLocked) disputes/chargeback.ts:328 | startsWith('Representment') chargeback.ts:335 |
| 73 | service/disputes/CbRecord.tsx:452 | Bank follow-up › Bank status | B | `cbBankStatuses` | none (free string disputes/chargeback.ts:403) | |
| 74 | service/disputes/CbRecord.tsx:467 | Close › Outcome | B | `cbOutcomes` | replace z.enum at disputes/chargeback.ts:416 with zMaster('cbOutcomes'); no mongoose enum (disputes/model.ts:210 String) | |
| 75 | service/disputes/CbRecord.tsx:667 | Verify data › Funding model | C | — (dropped by BE; derive from `siteTypes`) | none | Full Funding / Self Funding / Business Model / CRA labels |
| 76 | service/disputes/CbRecord.tsx:738 | Evidence › Txn confirmation | B | `cbTxnConfirmations` | replace z.enum at disputes/chargeback.ts:225 with zMaster('cbTxnConfirmations'); no mongoose enum (disputes/model.ts:165 String) | also mobile EvidenceForm |
| 77 | service/disputes/CbRecord.tsx:752 | Evidence › Evidence kind | C | `cbEvidenceKinds` | keep enum (codesLocked) disputes/chargeback.ts:225 | required kinds chargeback.ts:232 |
| 78 | service/disputes/FtdForm.tsx:337 | Failed-txn dispute › Machine type | C | `ftdMachineTypes` | keep (z.string disputes/ftd.ts:127) | 'CRM' branches |
| 79 | service/disputes/FtdForm.tsx:344 | FTD › TXN type | B | `ftdTxnTypes` | replace z.enum at disputes/ftd.ts:35 (PATCH reuses it at :127) with zMaster('ftdTxnTypes'); no mongoose enum (disputes/model.ts:48 String) | |
| 80 | service/disputes/FtdRecord.tsx:305 | Log response › Response from | B | `ftdResponseFrom` | replace z.enum at disputes/ftd.ts:308 with zMaster('ftdResponseFrom'); no mongoose enum | |
| 81 | service/disputes/FtdRecord.tsx:364 | Resolve › Outcome | B | `ftdOutcomes` | replace z.enum at disputes/ftd.ts:323 with zMaster('ftdOutcomes'); no mongoose enum | |

#### 5.4 Workflow and reports

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 82 | workflow/WorkflowTasks.tsx:576 | Simulate event › Module | C | `workflowModules` | keep enum (codesLocked) workflow/routes.ts:79 + workflow/model.ts:43, :92 | FE const 19 vs BE 21 (Franchise, Master Data missing in FE); seed = BE 21 |
| 83 | workflow/WorkflowTasks.tsx:582 | Simulate › Event | C | `workflowEvents` | keep enum (codesLocked) workflow/routes.ts:80 + workflow/model.ts:44 | |
| 84 | workflow/WorkflowTasks.tsx:609 | Simulate › Priority | C | `workflowPriorities` | keep enum (codesLocked) workflow/routes.ts:84 + workflow/model.ts:102 | |
| 85 | reports/financial/DlrEditor.tsx:126 | DLR3 row › Denomination | C | — (numeric key, keep in code) | keep DLR3_DENO_ORDER reports/mis.ts:199 | sort/uniqueness key |

Record lookups not listed as rows (WorkflowTasks.tsx:390/:600, complaint owners, FtdRecord.tsx:341, CreateComplaint.tsx:851/954, AlfRegister, daak persona): — (record lookup).

#### Filters (§13 Operations)

- AlfForecastSheet.tsx:148-160 → `alfForecastTypes` (type), ALF forecast statuses stay code
- AlfRegister.tsx:162-174 → ALF statuses (code), `alfPurposes` if a purpose filter exists
- business/AlfForecast.tsx:160-186,623 → `alfForecastTypes`
- BmCashForecast.tsx:276-289 → `cashForecastKinds`, `craAgencies`, `states` / `banks`
- SiteExpenses.tsx:149 → `bmExpenseHeads`
- CallingModule.tsx:184-243 → `callPurposes`, `callStatuses`, `siteTypes`
- CashOverview.tsx:173-185,334-340 → `opsChecklistStatuses`, `machineTypes`
- CashRegister.tsx:291-307 → `cashKinds`, `cashBoxTypes`
- cbr/* → `cashBoxTypes`, `craAgencies`
- DmsDatabase.tsx:218-547 → outside this section's keys (site/bank/state lists)
- EodList.tsx:143-192, EodOverview.tsx:104-122, EodHistory.tsx:114-151 → `eodPurposes`, `eodCategories`, `eodAuditReasons`, `siteTypes`
- MonthlyEod.tsx:182-271 → `eodMonthlyFundTypes`, `siteTypes`
- HampReport.tsx:184 → `opsChecklistStatuses`
- intel/Mis.tsx:140-401, ServerMisReport.tsx:69, NonTxnPenalty.tsx:160-675 → `siteTypes` / `states` / `banks` (no section-5 key)
- RpRollsList.tsx:203-502 → `rpDeliveryStatuses`, `machineTypes`, dak `courier`, `hubLocations`, `states`
- TdsList.tsx:111-157, TdsReport.tsx:68-93, TxnList.tsx:128-271, TxnWeekly.tsx:93, WlaList.tsx:114-129, WlaReport.tsx:63-77 → month / record filters (no master)
- WlaIndent.tsx:158-167 → `wlaOperators`
- ComplaintsPage.tsx:368-451, Overview.tsx:124-126, OperationsDashboard.tsx:218-236, AssetsDashboard.tsx:388-518 → `complaintPriorities`, `complaintDepartments`, `complaintStatuses`, `atmComponents`; category = Complaint Type master
- DisputesPage.tsx:280-464 → `cbOutcomes`, `ftdOutcomes`, `ftdTxnTypes`, `cbNatureOfIncident`, `siteTypes`
- FranchiseUploadsPage.tsx:163-172 → `franchiseUploadCategories` (franchise section)
- WorkflowTasks.tsx:217-221 → `workflowModules`, `workflowPriorities`
- reports/CbrDatabase.tsx:190-208, Dlr.tsx:151-157, SheetPages.tsx:94,149, MonthlyCbrMis.tsx:389-793, MonthlyTxns.tsx:162-413 → `cashKinds` / `siteTypes` / `states` (no new key)

### §6 Finance — wiring checklist

Defs: `dd-be/src/modules/masters/defs/finance.ts` (FINANCE_DEFS). BE paths below are under `dd-be/src/modules/`. Finance register data is a Mixed `data` field (engine.ts:123), so finance registers have **no mongoose enums** — only zod. Franchise self-service (`finance/self.ts`) repeats the CLF / SD zod enums and must be changed together with the register.

#### 6.1 Registers

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | finance/registers.tsx:402 | SD › Vendor category | A | `payeeAccounts` (category) | none (free string) | already a Category source |
| 2 | registers.tsx:403 | SD › Payee bank | B→A | `banks` | none (free string) | BANK_NAMES lookup.ts:131 |
| 3 | registers.tsx:404 | SD › HPY / vendor account no. | A | `payeeAccounts` | none (free string) | |
| 4 | registers.tsx:408 | SD › FR bank name | B→A | `banks` | none (free string) | |
| 5 | registers.tsx:411 | SD › Payment type | C | `sdPaymentTypes` | keep enum (codesLocked) finance/sd/index.ts:44, finance/self.ts:74 | BE has 'Other', FE const (registers.tsx:209) lacks it; Cash rules sd/index.ts:104,106 |
| 6 | registers.tsx:414 | SD › Deposit category | B | `depositCategories` | replace z.enum at finance/sd/index.ts:59 and finance/self.ts:80 with zMaster('depositCategories') (no mongoose enum — Mixed data) | 'Security Deposit' locked (mobile SdForm.tsx:45 hard-codes it) |
| 7 | registers.tsx:421 | SD › SD plan | A | `plans` | none (free string; amount checked sd/index.ts:27) | |
| 8 | registers.tsx:518 | CLF › HPY code | R | — (record lookup) | — | |
| 9 | registers.tsx:526 | CLF › CLF count | C | `clfCounts` | keep enum (codesLocked) finance/clf/index.ts:15, finance/self.ts:51 | mobile ClfForm offers 1st–4th only |
| 10 | registers.tsx:528 | CLF › Payment type | B | `paymentModes` | replace z.enum at finance/clf/index.ts:20 and finance/self.ts:53 with zMaster('paymentModes') (drop CLF_PAYMENT_TYPES :13) | FE should offer only the CLF-relevant subset (NEFT, RTGS, IMPS, UPI, Axis Indent, ICICI SR) or the full list — decide |
| 11 | registers.tsx:531 | CLF › Settlement bank | B | `settlementChannels` + `banks` | none (free string, finance/clf/index.ts:28) | CLF_BANKS (@/data/financeClf.ts:57) mixes 3 channels + 8 bank spellings (HDFC/HDFC Bank, SBI/State Bank of India dupes); combo should read both masters |
| 12 | registers.tsx:561 | CLF › Bank | B→A | `banks` | none (free string) | |
| 13 | registers.tsx:679 | GST invoice › Financial year | C | — (computed FY, zFy) | none | |
| 14 | registers.tsx:695 | GST invoice › GST rate | C | `gstRates` | keep enum (codesLocked) finance/gst/index.ts:140 (literals) | numeric values; master values are strings |
| 15 | registers.tsx:696 | GST invoice › Inter-state | C | — (boolean) | — | |
| 16 | registers.tsx:716 | GST invoice › Status | C | `gstInvoiceStatuses` | keep enum (codesLocked) finance/gst/index.ts:151 | FE hides 'Reconciled' |
| 17 | registers.tsx:796 | GST mapping › GST status | C | `gstApplicability` | keep enum (codesLocked) finance/gst/index.ts:20 | |
| 18 | registers.tsx:814 | GST mapping › State | B→A | `states` (meta gstStateCode) | none (free string, gst/index.ts:28) | STATES financeGst.ts:36 (16) |
| 19 | registers.tsx:816 | GST mapping › Place of supply | B→A | `states` | none (free string) | |
| 20 | registers.tsx:817 | GST mapping › Registration type | C | `gstRegistrationTypes` | keep enum (codesLocked) finance/gst/index.ts:30,65 | branches gst/index.ts:97, monthly.ts:172 |
| 21 | registers.tsx:818 | GST mapping › Filing frequency | B | `gstFilingFrequencies` | replace z.enum at finance/gst/index.ts:31 and :66 (recipient) with zMaster('gstFilingFrequencies') | required when GST applicable (gst/index.ts prepare loop) |
| 22 | registers.tsx:819/:821 | GST mapping › CGST / SGST rate | C | `gstSplitRates` | keep (number 0-28, gst/index.ts:53-54) | |
| 23 | registers.tsx:822 | GST mapping › IGST rate | C | `gstRates` | keep (number, gst/index.ts:54) | |
| 24 | registers.tsx:836-841 | GST recipient › Place of supply / reg. type / filing / rates | B→A / C / B / C | `states` / `gstRegistrationTypes` / `gstFilingFrequencies` / `gstRates`+`gstSplitRates` | see #18-23 (gst/index.ts:59-75) | counted once with #18-23 |
| 25 | registers.tsx:851 | GST mapping › Bank name | B→A | `banks` | none (free string) | |
| 26 | registers.tsx:860 | GST mapping › Verification status | C | `gstVerificationStatuses` | keep enum (codesLocked) finance/gst/index.ts:40 | 'Verified' required before approve (:111) |
| 27 | registers.tsx:924 | Settlement mapping › Account type (tabs) | C | `settlementMappingTypes` | keep enum (codesLocked) finance/settlement/index.ts:39 | → site settlementTypes WLA/AXIS/ICICI (:37) |
| 28 | registers.tsx:940 | Settlement mapping › Bank name | B→A | `banks` | none (free string) | |
| 29 | registers.tsx:961 | Settlement mapping › Address state | B→A | `states` | none (free string, settlement/index.ts:61) | |
| 30 | RecordForm.tsx:457/478 | Vendor KYC table › Document type | B | `financeDocTypes` (meta.lists 'vendorKyc') | none (free zText(60), finance/settlement/index.ts:63) | 'PAN Card' / 'Aadhaar No.' locked (KYC_ROWS pre-fill, RecordForm.tsx:428, registers.tsx:255) |
| 31 | registers.tsx:974 (RecordForm.tsx:383) | Settlement docs (WLA) › Document type | B | `financeDocTypes` ('settlementWla') | none (stored as files.purpose, files/model.ts:30) | |
| 32 | registers.tsx:975 | Settlement docs (Axis/ICICI) › Document type | B | `financeDocTypes` ('settlementAxisIcici') | none (files.purpose) | |
| 33 | registers.tsx:1075 / :1080 | A/C change › Existing / new bank | B→A | `banks` | none (free string, accounts/index.ts:63) | 2 fields |
| 34 | registers.tsx:1084 | A/C change › Document type | B | `financeDocTypes` ('acChange') | none (files.purpose) | |
| 35 | registers.tsx:1138 | Account opening › Current account type | B | `accountOpeningTypes` | none (free zText(40), finance/accounts/index.ts:17) | BE comment says 'Individual Current Account'; FE + seed store 'Individual' |
| 36 | registers.tsx:1145 | Account opening › Bank | B→A | `banks` | none (free string) | |
| 37 | registers.tsx:1159 | Account opening › Status | C | `accountOpeningStatuses` | keep enum (codesLocked) finance/accounts/index.ts:34 | approval sets Active (:58) |
| 38 | registers.tsx:1164 | Account opening › Document type | B | `financeDocTypes` ('accountOpening') | none (files.purpose) | |
| 39 | registers.tsx:1201 | Settlement bank › Bank | B→A | `banks` | none (free string) | |
| 40 | registers.tsx:1206 | Settlement bank › Account type | B | `settlementAccountTypes` | replace z.enum at finance/settlement/index.ts:15 with zMaster('settlementAccountTypes') | FE default 'Nodal' (registers.tsx:1196) |
| 41 | registers.tsx:1208 | Settlement bank › Settlement cycle | B | `settlementCycles` | replace z.enum at finance/settlement/index.ts:19 with zMaster('settlementCycles') | FE default CYCLES[1] (registers.tsx:1196) — switch to value |
| 42 | registers.tsx:1209 | Settlement bank › Bank status | C | `settlementBankStatuses` | keep enum (codesLocked) finance/settlement/index.ts:20 | |
| 43 | registers.tsx:1274 | Payout account › Bank | B→A | `banks` | none (free string) | |
| 44 | registers.tsx:1279 | Payout account › Account type | B | `bankAccountTypes` | replace z.enum at finance/accounts/index.ts:132 with zMaster('bankAccountTypes') | |
| 45 | registers.tsx:1286 | Payout account › Document type | B | `financeDocTypes` ('payoutAccount') | none (files.purpose) | 'Cancel Cheque' vs 'Cancelled Cheque', 'Passbook' vs 'Passbook Copy' near-dupes |
| 46 | registers.tsx:1334 | TDS compliance › Section | B | `tdsSections` | replace z.enum at finance/tdscompliance/index.ts:11 with zMaster('tdsSections') | FE default '194N' (registers.tsx:1324) |
| 47 | registers.tsx:1335 | TDS compliance › FY | C | — (computed FY) | none | |
| 48 | registers.tsx:1343 | TDS compliance › TDS rate | C | `tdsRates` | keep (zPct(30), finance/tdscompliance/index.ts:14) | numeric; could reuse payout rules.tdsRates (A) |
| 49 | registers.tsx:1346 | TDS compliance › Form 15G/15H | C | `tdsForm15GStatuses` | keep enum (codesLocked) finance/tdscompliance/index.ts:16 | |
| 50 | registers.tsx:1347 | TDS compliance › Compliance status | C | `tdsComplianceStatuses` | keep enum (codesLocked) finance/tdscompliance/index.ts:17 | |
| 51 | registers.tsx:1406 / :1497 | Salary / staff expense › Employee | R | — (record lookup) | — | 2 fields |
| 52 | registers.tsx:1410 | Salary › FY | C | — (computed FY) | none | |
| 53 | registers.tsx:1411 | Salary › Month | C | `salaryMonths` | keep enum (codesLocked) finance/salary/index.ts:15 | |
| 54 | registers.tsx:1442 | Salary › Bank | B→A | `banks` | none (free string) | |
| 55 | registers.tsx:1445 (+ RegisterList.tsx:568) | Salary › Payment status | C | `salaryPaymentStatuses` | keep enum (codesLocked) finance/salary/index.ts:30 | |
| 56 | registers.tsx:1501 | Staff expense › Expense category | B | `staffExpenseCategories` | replace z.enum at finance/staffexpense/index.ts:13 with zMaster('staffExpenseCategories') | |
| 57 | registers.tsx:1523 | Staff expense › Bank | B→A | `banks` | none (free string) | |
| 58 | registers.tsx:1526 | Staff expense › Payment status | C | `staffExpensePaymentStatuses` | keep enum (codesLocked) finance/staffexpense/index.ts:26 | |
| 59 | registers.tsx:1587 | Overage › Payment type (combo + Other) | B | `overagePaymentTypes` (allowInlineAdd) | none (free zText(60), finance/overage/index.ts:29); make canonicalType (:49) and GET /options (:132) read the master instead of OVERAGE_TYPES | FE ignores /options today |
| 60 | registers.tsx:1602 | Overage › Bank | B→A | `banks` | none (free string) | |
| 61 | registers.tsx:1611 | Overage › Payment mode | C | `overagePaymentModes` | keep enum (codesLocked) finance/overage/index.ts:43 | Cash rules :85-86 |
| 62 | registers.tsx:1681 | ICICI SR › Status | C | `iciciSrStatuses` | keep enum (codesLocked) finance/iciciSr/index.ts:42 | |
| 63 | registers.tsx:1687 | ICICI SR › Bank | B→A | `banks` | none (free string) | |

#### 6.2 Other finance screens

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 64 | finance/CompanySettings.tsx:267 | Company settings › State | B→A | `states` (meta gstStateCode) | none (free string) | replaces STATE_CODES |
| 65 | CompanySettings.tsx:327 | Company accounts › Bank | A | `banks` | none (free string) | unify Company-settings banks with `banks` |
| 66 | CompanySettings.tsx:355 | Company accounts › Account purpose | C | `companyAccountPurposes` | keep enum (codesLocked) settings/routes.ts:21 + mongoose settings/model.ts:68 | 'Payout source' read by code |
| 67 | FinanceControls.tsx:99/:102 | Approval chain › Verify / approve roles | C | — (identity roles, not a finance master) | keep enum finance/approvalChain.ts:47 | owned by Identity |
| 68 | FinanceOverview.tsx:312 | PAN group › Decision | C | `financePanGroupStatuses` | keep enum (codesLocked) finance/groups.ts:165 (+ mongoose :42) | |
| 69 | GstEngine.tsx:166 | GST run › Data source | C | `gstRunSources` | keep enum (codesLocked) finance/gst/routes.ts:92 + mongoose gst/monthly.ts:68 | |

#### 6.3 Payouts

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 70 | payouts/AccountRecord.tsx:368 | Beneficiary › Beneficiary type | C | `payoutBeneficiaryTypes` | keep enum (codesLocked) payout/accounts/routes.ts:17 + mongoose payout/accounts/model.ts:40 | TIER_OF |
| 71 | AccountRecord.tsx:372 | Beneficiary › Business vertical | C | `payoutVerticals` | keep mongoose enum payout/accounts/model.ts:43; **add** `vertical` to the zod body at payout/accounts/routes.ts:~17-29 (dropped today) | bug |
| 72 | AccountRecord.tsx:410 | Beneficiary › Bank name | A | `banks` | none (free string) | |
| 73 | AccountRecord.tsx:422 | Beneficiary › Account type | B | `bankAccountTypes` | replace z.enum at payout/accounts/routes.ts:27 with zMaster('bankAccountTypes') + drop mongoose enum at payout/accounts/model.ts:51 | |
| 74 | AccountRecord.tsx:431 | Beneficiary › Document type | B | `financeDocTypes` ('beneficiary') | none (not sent; FileField purpose is fixed 'payout-beneficiary') | docType is lost today |
| 75 | BmCategories.tsx:231 | BM category › Business model (datalist) | B | `bmBusinessModels` | none (free string, payout/business/routes.ts:21) | |
| 76 | BmCategories.tsx:237 | BM category › Applicable payout | C | — (boolean) | — | |
| 77 | BmCategories.tsx:238 | BM category › Partner share rule | B\* | `bmShareRules` | none (free string, payout/business/routes.ts:24) | 'None' locked (SiteDetail.tsx:70) |
| 78 | BmCategories.tsx:240 | BM category › Status | C | `payoutActiveStatuses` | keep enum (codesLocked) payout/business/routes.ts:26 + mongoose payout/business/model.ts:34 | |
| 79 | BmCategories.tsx:246 | BM category › Expense heads (chips) | C | `bmExpenseHeads` | keep enum (codesLocked) payout/business/routes.ts:23 (+ mongoose business/model.ts:148 on expenses) | MANDATORY_HEADS, Rent; same list as §5.1 #12 SiteExpenses |
| 80 | BmPayoutForm.tsx:116 | BM payout › Financial year | B→A | — (Company settings `fyOptions`, not a master) | none (not sent) | FY_OPTIONS @/data/payout.ts:512 |
| 81 | BmSiteForm.tsx:241 | BM site › Business model | B | `bmBusinessModels` | none (not sent on create; model payout/business/model.ts:79 String) | list = 2 + category values |
| 82 | BmSiteForm.tsx:242 | BM site › Site status | C | `payoutActiveStatuses` | keep enum (codesLocked) payout/business/routes.ts:62 + mongoose payout/business/model.ts:84 | |
| 83 | BmSiteForm.tsx:245 | BM site › Map to (radio) | C | `bmSiteMapTo` | none (UI only; sets mfId / superMfId) | |
| 84 | PlanMapping.tsx:140 | Plan mapping › Vertical | C | `payoutVerticals` | keep enum (codesLocked) payout/plans/routes.ts:154 + mongoose payout/plans/model.ts:143 | |
| 85 | PlanMapping.tsx:170 | Plan mapping › Applicable beneficiary | C | `payoutMappingBeneficiaries` | keep enum (codesLocked) payout/plans/routes.ts:154 + mongoose payout/plans/model.ts:149 | plans/service.ts:359 |
| 86 | planWizardParts.tsx:278 | Plan › Model type | B\* → C | `payoutPlanModelTypes` | keep enum (codesLocked) payout/plans/routes.ts:27 + mongoose payout/plans/model.ts:79 | ATM/CRM machine class, not `machineTypes` makes (§14.1 "class stays C") |
| 87 | planWizardParts.tsx:283 | Plan › Plan type | B | `payoutPlanTypes` | replace z.enum at payout/plans/routes.ts:26 with zMaster('payoutPlanTypes') + drop mongoose enum at payout/plans/model.ts:78 | |
| 88 | planWizardParts.tsx:291 | Plan › Vertical | C | `payoutVerticals` | keep enum (codesLocked) payout/plans/routes.ts:24 + mongoose payout/plans/model.ts:76 | |
| 89 | planWizardParts.tsx:310 | Plan › Applicable for | C | `payoutApplicableFor` | keep enum (codesLocked) payout/plans/routes.ts:28 + mongoose payout/plans/model.ts:80 | |
| 90 | planWizardParts.tsx:339 | Plan › GST rate | C | `gstRates` | keep (literals payout/plans/routes.ts:30) | FE GST_RATES are strings '0'..'28' |
| 91 | planWizardParts.tsx:425 | Plan › Plan category | C | `payoutPlanCategories` | keep enum (codesLocked) payout/plans/routes.ts:31 + mongoose payout/plans/model.ts:83 | |
| 92 | planWizardParts.tsx:484 | Plan incentive › Incentive type | C | `payoutIncentiveTypes` | keep enum (codesLocked) payout/plans/routes.ts:18 | |
| 93 | planWizardParts.tsx:486 | Plan incentive › Applicable to | C | `payoutIncentiveTo` | keep enum (codesLocked) payout/plans/routes.ts:18 | |
| 94 | planWizardParts.tsx:487 | Plan incentive › Calculation basis | B | `incentiveBases` | none (free max(60), payout/plans/routes.ts:18) | FE default 'Per Site' (planWizardParts.tsx:510) |
| 95 | planWizardParts.tsx:488 | Plan incentive › Transaction type | B | `incentiveTxnTypes` | replace z.enum(TXN_TYPES) at payout/plans/routes.ts:18 with zMaster('incentiveTxnTypes') (model.ts:86 is plain String) | FE default 'Both' |
| 96 | planWizardParts.tsx:491 | Plan incentive › Payment frequency | C | `payoutIncentiveFrequencies` | keep enum (codesLocked) payout/plans/routes.ts:18 | |
| 97 | planWizardParts.tsx:496 / :501 / :536 / :553 | Plan › Rental kind / rental to / GST applicable / guarantee type | C | `payoutRentalKinds` / `payoutRentalTo` / — (boolean) / `payoutGuaranteeTypes` | keep enums (codesLocked) payout/plans/routes.ts:19 (kind, applicableTo), :39 + mongoose model.ts:91 (guaranteeType) | plans/service.ts:74-81 |
| 98 | payouts/Registers.tsx:294 | Registers › TDS / GST % | A | — (payout rules `tdsRates`) | none (browser only) | |
| 99 | Release.tsx:450 | Release › Pay from | A | — (Company settings bank accounts) | none (free string) | |
| 100 | Release.tsx:467 | Release › Payment mode | C | `payoutReleaseModes` | keep enum (codesLocked) payout/monthly/routes.ts:128 | bank file |
| 101 | Rules.tsx:20-30 | Payout rules › 6 policy decisions + rentAlreadyDeducted | C | `payoutRuleTlShareTypes`, `payoutRuleTlAllocations`, `payoutRuleBmOwnership`, `payoutRulePartnerShareBases`, `payoutRuleStaffExpenseModes`, `payoutRuleExpenseAccounting`, `payoutRuleNegativeProfitTreatments`; rentAlreadyDeducted — (boolean) | keep enums (codesLocked) payout/rules/index.ts:111,114,116,119,120,121,123 | negativeProfitTreatment is free text in FE (Rules.tsx:31) but BE enum :123 — FE should read the master |
| 102 | RunRecord.tsx:570 | Run line › Entry type | C | `payoutAdjustmentKinds` | keep enum (codesLocked) payout/monthly/routes.ts:119 | |
| 103 | TeamLeader.tsx:465 | TL rule › Profit sharing type | C | `tlProfitShareTypes` | keep enum (codesLocked) payout/accounts/routes.ts:64 + mongoose payout/accounts/model.ts:93 | |
| 104 | TlCalculation.tsx:407 | TL share › Payment status | C | `tlPaymentStatuses` | keep enum (codesLocked) payout/accounts/routes.ts:108 + mongoose payout/accounts/model.ts:141 | |
| R | BmPayoutForm.tsx:118, BmSiteForm.tsx:213/228/266-272, PlanMapping.tsx:144/148/305/455-463, planWizardParts.tsx:304, RunRecord.tsx:561, TeamLeader.tsx:417/:428, Accounts.tsx:425, FinanceControls.tsx:297, AccountRecord.tsx:377-397 | record pickers | R | — (record lookup) | — | TeamLeader.tsx:417 uses fake `TEAM_LEADERS` |

#### paymentModes — other (non-§6) fields that read it

| FE file:line | Form › Field | BE change |
|---|---|---|
| mobile/screens/accounts/ClfForm.tsx:143 | CLF (app) › Payment type | via finance/self.ts:53 (above) |
| people/hrms/ExpenseForm.tsx:353 | Claim line › Payment mode | replace z.enum at hrms/routes.ts:51 with zMaster('paymentModes') + drop mongoose enum at hrms/model.ts:92 (keep default 'UPI') |
| operations/business/SiteExpenses.tsx:363 | BM site expense › Payment mode | replace z.enum at payout/business/routes.ts:89 with zMaster('paymentModes'); FE does not send the mode on create, and 'NEFT / RTGS' is rejected today |
| franchise/wizard/masterSteps.tsx:339 | Application › Payment mode | none (form Mixed, onboarding/model.ts) |
| franchise/EmployeeForm.tsx:787 | Employee › Salary payout mode | none (profile Mixed, onboarding/routes.ts:155) |

### Filters (§13 Finance)

- registers.tsx sd 311-318: paymentType → `sdPaymentTypes`; depositCategory → `depositCategories`; sdStatus → `sdDepositStatuses`; frBankName → `banks`
- clf 447-454: clfStatus → `clfCounts`; paymentType → `paymentModes`; settlementBank → `settlementChannels` + `banks`; bankName → `banks`
- gst-invoices 589-592: fYear → Company settings FY; invoiceStatus → `gstInvoiceStatuses`; paymentStatus → `gstPaymentStatuses`
- gst-mappings 741-743: state → `states`; registrationType → `gstRegistrationTypes`; verificationStatus → `gstVerificationStatuses`
- settlement 876-879: mappingType → `settlementMappingTypes`; bankName → `banks`
- ac-change 998: newBank → `banks`
- openings 1105-1108: accountType → `accountOpeningTypes`; accountStatus → `accountOpeningStatuses`; bankName → `banks`
- settlement-banks 1179-1181: accountType → `settlementAccountTypes`; bankStatus → `settlementBankStatuses`; settlementCycle → `settlementCycles`
- payout-accounts 1227: payoutStatus → `payoutAccountStatuses`
- tds 1301-1305: financialYear → FY; sectionCode → `tdsSections`; complianceStatus → `tdsComplianceStatuses`; form15GStatus → `tdsForm15GStatuses`
- salaries 1366-1370: month → `salaryMonths`; paymentStatus → `salaryPaymentStatuses`; department → `departments`; bankName → `banks`
- staff-expenses 1469-1472: category → `staffExpenseCategories`; paymentStatus → `staffExpensePaymentStatuses`; department → `departments`; bankName → `banks`
- overage 1553-1554: paymentType → `overagePaymentTypes`; paymentMode → `overagePaymentModes`
- icici-sr 1637: srStatus → `iciciSrStatuses`
- RegisterList.tsx:415: status → `financeRecordStatuses`
- FinanceOverview.tsx:158 (verify / approve stage, UI only) — none; :216 → `financePanGroupStatuses`
- GstEngine.tsx:288 exception status, :550 dispatch status — system statuses (EXC_STATUSES gst/monthly.ts:36, DISPATCH_STATUSES gst/dispatch.ts:46), not masters; :429 → `gstPaymentStatuses`
- GstInvoiceReport.tsx:121 FY → Company settings FY; :135 vendor → record values (R)
- payouts (Accounts, BmCategories, BmPayouts, PlanMapping, Plans, Runs, …): vertical → `payoutVerticals`; beneficiaryType → `payoutBeneficiaryTypes` / `payoutMappingBeneficiaries`; status (BM) → `payoutActiveStatuses`; expense head → `bmExpenseHeads`; businessModel → `bmBusinessModels`; TL payment → `tlPaymentStatuses`; other batch / plan / approval statuses are system statuses (no master)

#### 7. Legal

FE paths relative to `dd-fe/v2/src/modules/`; BE paths relative to `dd-be/src/modules/`.

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | legal/DocDialogs.tsx:297 | Upload signed copy › Document type | C | legalUploadChoices | none (FE-only routing choice; stored kind validated by z.enum(DOC_KINDS) at legal/routes.ts:58) | CHQ / NOT / OTH are not DocKinds; they route to cheque / notice forms. Not stored as-is. |
| 2 | legal/DocDialogs.tsx:307 | Upload PVC › PVC type | C | pvcTypes | keep enum (codesLocked): legal/routes.ts:164 z.enum(PERSON_TYPES); mongoose legal/model.ts:236 is free String | Same codes as pvcPersonTypes, different labels (FR = "Franchise"). Candidate to merge into pvcPersonTypes. |
| 3 | legal/DocDialogs.tsx:318 | Upload PVC › Person | R | — (record lookup) | — | PVC person register |
| 4 | legal/DocDialogs.tsx:328 (+4 forms) | Several › Site ID | R | — (record lookup) | — | Site Master |
| 5 | legal/DocDialogs.tsx:336 | Upload agreement › Link status | B | legalLinkStatuses | none (free string: legal/routes.ts:58 `linkStatus: z.string().max(40)`) | Not a stored field: legal/service.ts:113 folds it into the upload note "(Status: …)". New labels must stay ≤ 40 chars or the max must be raised. No usage count possible. |
| 6 | legal/DocDialogs.tsx:365 | Upload notice › Notice type | B | noticeTypes | replace z.enum at legal/routes.ts:193 (`noticeType: z.enum(NOTICE_TYPES)`) with zMaster('noticeTypes'); no mongoose enum to drop (legal/model.ts:315 is plain String) | Inventory says "zod + mongoose enum legal/model.ts:265" — :265 is only the const; mongoose has no enum. NoticeList.tsx:120 shows 'Legal Notice' as fallback for empty type. |
| 7 | legal/DocDialogs.tsx:462 | Share original › Document | C | legalDocKinds | keep enum (codesLocked): legal/routes.ts:58,63 + mongoose legal/model.ts:83 | DOC_SEQUENCE / SITE_LEGAL_KEY / DOC_META branch on codes. FE DOC_META titles differ in case from BE ("Letter of intent" vs "Letter of Intent"); seed uses BE. |
| 8 | legal/DocDialogs.tsx:558 | Share revision › Reason | B | legalRevisionReasons | none (free string: legal/routes.ts:71 `reason: z.string().min(3).max(500)`) | 'Signed upload rejected' locked: pre-selected at DocDialogs.tsx:503 when the upload was rejected (FE uses REVISION_REASONS[0] — switch to the code). Stored in legal_documents.versions.superseded.reason + legal_events note. |
| 9 | legal/DocDialogs.tsx:717 | Courier dispatch › Direction | B* | legalCourierDirections | replace z.enum at legal/routes.ts:80 with zMaster('legalCourierDirections') + drop mongoose enum at legal/model.ts:74 (CourierSchema.direction); widen CourierEntry type at legal/model.ts:46 | 'To Franchise' / 'From Franchise' locked: sites/lifecycle.ts:54,56 and mobile/screens/legal/DocView.tsx:229 compare them. Inventory marked plain B. |
| 9a | legal/DocDialogs.tsx:725 | Courier dispatch › Courier (free text) | B→A | couriers (dak `courier`) | none (free string: legal/routes.ts:80 `courier: z.string().min(2).max(60)`) | Inventory "free-text fields that should become pickers". |
| 10 | legal/DocDialogs.tsx:799 | Courier status › Status | C | legalCourierStatuses | keep enum (codesLocked): legal/routes.ts:83 + mongoose legal/model.ts:74 | service.ts:314 |
| 11 | legal/ChequeForm.tsx:165 | Cheque › Type | B* | chequePartyTypes | replace z.enum at legal/routes.ts:117 (and list filter legal/routes.ts:137) with zMaster('chequePartyTypes') + drop mongoose enum at legal/model.ts:188 | 'FR' locked: written by franchisee cheque route (legal/service.ts:505). 'Party Vendor' = older records only; FE offers CHEQUE_NEW_TYPES (5) — admin should deactivate it after seeding. BE order seeded (Employee first); FE shows FR first. |
| 12 | legal/ChequeForm.tsx:229 | Cheque › Dispatched to | B | chequeDispatchTo | replace z.enum at legal/routes.ts:130 (keeps '' allowed) with zMaster('chequeDispatchTo') + drop mongoose enum at legal/model.ts:206 (keep default '') | |
| 13 | legal/ChequeForm.tsx:237 | Cheque › Acknowledgement | C | chequeAckStatuses | keep enum (codesLocked): legal/routes.ts:125,137 + mongoose legal/model.ts:196 | |
| 14 | legal/ChequeForm.tsx:281 | Cheque rows › Allotted to | C | chequeAllottedTo | keep enum (codesLocked): legal/routes.ts:135, legal/routes.ts:256 (my-legal) + mongoose legal/model.ts:207 | service.ts:505 maps Hitachi / Dexter / Both to cheque numbers. |
| 14a | legal/ChequeForm.tsx:272 | Cheque rows › FR bank (free text) | B→A | banks | none (free string: legal/routes.ts:135 `bankName: z.string().min(2).max(100)`) | Inventory "free-text fields that should become pickers". |
| 15 | legal/ChequeForm.tsx:301 | Cheque › Documents type | B* | chequeDocTypes | replace z.enum at legal/routes.ts:131 (default 'Cheque Scan PDF') with zMaster('chequeDocTypes') + drop mongoose enum at legal/model.ts:199 | 'Cheque Scan PDF' locked: BE default, ChequeForm.tsx:51 default, written by mobile NewCheque.tsx:84. Inventory marked plain B. |
| 16 | legal/ChequeForm.tsx:307 | Cheque › Handover staff | R | — (record lookup) | — | employees |
| 17 | legal/OtherForm.tsx:162 | Other document › Category | B* | legalOtherCategories | replace z.enum at legal/routes.ts:193 (and list filter legal/routes.ts:194) with zMaster('legalOtherCategories') + drop mongoose enum at legal/model.ts:318; widen OtherDocDoc.category type at legal/model.ts:284 | 'Legal Notice' locked (DocDialogs.tsx:220 writes it; NoticeList.tsx:27, OtherRecord.tsx:27, mobile OtherViews.tsx:13, Downloads.tsx:14, useLegalData.ts:164 filter on it). FE form offers only OTHER_NEW_CATEGORIES (5 of 11): the master needs a way to hide Legal Notice / legacy categories from the Other form while keeping them for filters. |
| 18 | legal/OtherForm.tsx:185 / OtherRecord.tsx:283 | Other document › Verification status | C | legalOtherStatuses | keep enum (codesLocked): legal/routes.ts:194,207 + mongoose legal/model.ts:324 | Labels seeded from otherStatusLabel (Action Required → "Returned"). |
| 19 | legal/PvcForm.tsx:140 | PVC › Type | C | pvcPersonTypes | keep enum (codesLocked): legal/routes.ts:164 | legal_pvc.type is plain String in mongoose (legal/model.ts:236). |
| 20 | legal/PvcForm.tsx:167 | PVC › Status | C | pvcStatuses | keep enum (codesLocked): legal/routes.ts:164,167 + mongoose legal/model.ts:240 | FE PvcList.tsx:15 has 4 values, BE adds 'Expired' (seeded). PVC_LOCKED_STATUSES = Active, Expired. |
| 21 | legal/PvcPersons.tsx:254 | New person › Person type | C | pvcPersonTypes | keep enum (codesLocked): legal/pvcRoutes.ts:105,119 + mongoose legal/pvcModel.ts:141 | |
| 22 | legal/PvcPersons.tsx:264 | New person › Employee | R | — (record lookup) | — | employees |
| 23 | legal/PvcPersonRecord.tsx:399 | Modification › Reason code | B* | pvcModificationReasons | replace z.enum at legal/pvcRoutes.ts:152 (`code: z.enum(MODIFICATION_REASONS)`) with zMaster('pvcModificationReasons'); no mongoose enum (legal/pvcModel.ts:229 plain String) | Stored string is 'OTHER' (upper case); locked — fallback at PvcPersonRecord.tsx:287. FE labels come from reasonLabel(); BE notification text (pvcService.ts:548) derives text from the code, not the label. |
| 24 | legal/PvcPersonRecord.tsx:411 | Override › Type | C | pvcOverrideKinds | keep enum (codesLocked): legal/pvcRoutes.ts:166 + mongoose legal/pvcModel.ts:314 | |
| 25 | legal/PvcPolicy.tsx:150 | Policy › Block level | C | pvcBlockLevels | keep enum (codesLocked): legal/pvcRoutes.ts:39 + mongoose legal/pvcModel.ts:81 | |
| 26 | legal/PvcPolicy.tsx:120 | Policy › Person types | C | pvcPersonTypes | keep enum (codesLocked): legal/pvcRoutes.ts:45 + mongoose legal/pvcModel.ts:88 | |
| 27 | legal/PvcPolicy.tsx:129 | Policy › Reminders | C | — (boolean) | — | Checkbox per policy field key (d30, d15 …); not an option list. |
| 28 | legal/PvcPolicy.tsx:159 | Policy › Restricted operations | C | pvcOperations | keep enum (codesLocked): legal/pvcRoutes.ts:57 + mongoose legal/pvcModel.ts:100 | Labels from PvcPolicy.tsx OPERATIONS. |
| 29 | legal/PvcPolicy.tsx:173-182 | Policy › Verifier / approver / override roles | C | — (identity ROLES) | — | Role list (access control), not a master. pvcRoutes.ts:40, pvcModel.ts:101-103. |

#### 12.1 Mobile app (v2)

FE paths relative to `dd-fe/v2/src/mobile/`.

| Inv # | FE file:line | Form › Field | Class | Master key | BE change | Notes |
|---|---|---|---|---|---|---|
| 1 | screens/eod/NewEod.tsx:107 | New EOD › Purpose | C | eodPurposes | per web owner (operations) | Copy of `EOD_PURPOSES` (@/data/eodStore) + "Random EOD" mode. |
| 2 | screens/eod/NewEod.tsx:116 | New EOD › CRM ATM | R | — (record lookup) | — | |
| 3 | screens/eod/NewEod.tsx:143 | New EOD › EOD category | B | eodCategories | per web owner (eod/routes.ts:32) | Same const as web. |
| 4 | screens/eod/NewEod.tsx:153 | New EOD › Audit reason | B* | eodAuditReasons | per web owner (eod/routes.ts:197) | 'Random audit' hard-coded at NewEod.tsx:24 (RANDOM_REASON). |
| 5 | screens/ops/parts.tsx:67 | Ack box › Language | C | web ack-language C list (operations owner; English/Hindi also in operations/shared.tsx, eod/EodForm.tsx) | per web owner | Confirm key name with operations defs. |
| 6 | screens/cbr/Entry.tsx:74 | CBR › ATM ID | R | — (record lookup) | — | |
| 7 | screens/cbr/Entry.tsx:96 | CBR › Form (segment) | C | — (fixed form switch axis / wla) | none | Mobile-only, but a UI layout switch written into remarks; no master. |
| 8 | screens/complaints/RaiseSteps.tsx:22 | Raise › ATM | R | — (record lookup) | — | |
| 9 | screens/complaints/RaiseSteps.tsx:55-90 | Raise › Category / type | A | Complaint Type master (existing) | none | `assertComplaintType` |
| 10 | screens/complaints/RaiseSteps.tsx:155 | Raise › FLM | C | web FLM C list (service owner; complaints/model.ts, CreateComplaint.tsx) | per web owner | Done / Not Done. |
| 11 | screens/complaints/RaiseSteps.tsx:167 | Raise › FLM fixed? | C | — (boolean) | — | |
| 12 | screens/chargeback/EvidenceForm.tsx:131 | CB evidence › Nature of incident | B* | cbNatureOfIncident | per web owner | Same const as web CbForm.tsx. |
| 13 | screens/chargeback/EvidenceForm.tsx:143 | CB evidence › Txn confirmation | B | cbTxnConfirmations | per web owner | |
| 14 | screens/chargeback/EvidenceForm.tsx:155 | CB evidence › Evidence kind | C | web `EVIDENCE_KINDS` C list (disputes owner; CbRecord.tsx) | per web owner | Confirm key name with operations defs. |
| 15 | screens/failedTxns/RaiseSteps.tsx:23 | FTD › ATM | R | — (record lookup) | — | |
| 16 | screens/failedTxns/RaiseSteps.tsx:39 | FTD › TXN type | B | ftdTxnTypes | per web owner | |
| 17 | screens/Alf.tsx:85 | ALF › ATM | R | — (record lookup) | — | |
| 18 | screens/Alf.tsx:97 | ALF › Purpose | B | alfPurposes | per web owner (alf/routes.ts:13) | Local copy `PURPOSES` — delete and read the master. |
| 19 | screens/Alf.tsx:166 | Indent › ATM | R | — (record lookup) | — | |
| 20 | screens/SfForecast.tsx:174 | Forecast › ATM | R | — (record lookup) | — | |
| 21 | screens/SfForecast.tsx:187 | Forecast › CRA feasibility | B→A | craAgencies | per web owner (forecast/routes.ts:15) | Short codes CMS / SIS / Writer / Brinks vs category names (§14.1 mapping). |
| 22 | screens/RpRolls.tsx:140 | RP rolls › ATM | R | — (record lookup) | — | |
| 23 | screens/uploads/NewUpload.tsx:118 | Upload › Category (cards) | B | mobileUploadCategories (defined in defs/legal.ts, section franchise) | none (free string: franuploads/routes.ts:49 `category: z.string().min(2).max(60)`) | Mobile-only (§14 called it franchiseUploadCategories). hint / icon / tone seeded in meta. KYC uploads write category 'KYC' (KycView.tsx:65) into the same field — keep validation free or add 'KYC'. |
| 24 | screens/uploads/NewUpload.tsx:139 | Upload › Site | R | — (record lookup) | — | |
| 25 | screens/legal/KycView.tsx:92 | Add KYC doc › Document type | B* | mobileKycDocTypes (defined in defs/legal.ts) | none (free string: franuploads/routes.ts:52 `docType: z.string().max(60)`) | Mobile-only (§14 called it kycDocTypes). 'Other Document' locked (KycView.tsx:41); the custom name is stored instead, so usage counts never see it. |
| 26 | screens/legal/NewCheque.tsx:101 | Add cheque › Site | R | — (record lookup) | — | |
| 27 | screens/legal/NewCheque.tsx:113 | Add cheque › Bank | B→A | banks | none (free string: legal/routes.ts:254 `bankName: z.string().max(120)`) | mobile/banks.ts (86) seeds `banks`. |
| 28 | screens/legal/NewCheque.tsx:119 | Add cheque › Allotted to | C | chequeAllottedTo | keep enum (codesLocked): legal/routes.ts:256 | Web copy at ChequeForm.tsx:11. |
| 29 | screens/legal/NewCheque.tsx:140 | Add cheque › Sent by (courier) | B→A | couriers (dak `courier`) | none (free string: legal/routes.ts:258 `courierName: z.string().max(80)`) | Spellings differ from dak list ('By hand'). |
| 30 | screens/accounts/ClfForm.tsx:104 | CLF › ATM | R | — (record lookup) | — | |
| 31 | screens/accounts/ClfForm.tsx:143 | CLF › Payment type | B | paymentModes | per web owner | |
| 32 | screens/accounts/ClfForm.tsx:154 | CLF › CLF count | C | web CLF-count C list (finance owner; finance/registers.tsx) | per web owner | 1st–4th |
| 33 | screens/accounts/GstNew.tsx:61 | GST › ATM | R | — (record lookup) | — | |
| 34 | screens/accounts/GstNew.tsx:85 | GST › GST rate | C | — (fixed tax rates) | — | 0 / 5 / 12 / 18 / 28 literals. |
| 35 | screens/accounts/SdForm.tsx:78 | SD › ATM | R | — (record lookup) | — | |
| 36 | screens/accounts/SdForm.tsx:103 | SD › Bank | B→A | banks | per web owner | |
| 37 | screens/accounts/BankRequestForm.tsx:103 | Bank change › Bank | B→A | banks | per web owner | |
| 38 | screens/accounts/Wla.tsx:113 | WLA upload › ATM | R | — (record lookup) | — | |
| 39 | screens/accounts/Wla.tsx:128 | WLA upload › PDF password protected? | C | — (boolean) | — | |
| 40 | screens/sites/StageView.tsx:105 | Checklist › Item status | A | installation checklists (existing) | none | |
| 41 | screens/sites/StageView.tsx:136 | Activation › Tech / cash live | C | web activation-status C list (projects owner; installation/InstallationRecord.tsx) | per web owner | Pending / Live. |
| 42 | screens/Login.tsx:198 | Login › Password / OTP | C | — (auth mode) | — | |
| 43 | screens/login/HelpSheets.tsx:47 | Forgot password › Send by | C | — (auth channel) | — | sms / email |

#### Filters (§13 Legal)

- ChequeList.tsx:107-128 → chequePartyTypes (type, uses CHEQUE_TYPES incl. Party Vendor), chequeAckStatuses (acknowledgement); site / franchise = record lookups.
- LegalDocuments.tsx:309-320 → status = LEGAL_STATUSES (C, no key) + due-date filter; no master. (Kind filter, where shown, → legalDocKinds.)
- NoticeList.tsx:55-70 → noticeTypes (drop its own `NOTICE_TYPES` copy at NoticeList.tsx:15).
- OtherList.tsx:104-125 → legalOtherCategories (category, all 11), legalOtherStatuses (status).
- PvcList.tsx:114-300 → pvcStatuses (status), pvcPersonTypes (type labels via PERSON_TYPE_LABEL).
- PvcOverrides.tsx:42 → override status (Active / Scheduled / Expired / Revoked) is C, no key.
- PvcPersons.tsx:83-108 → pvcPersonTypes (personType); compliance / reason / person status filters are C (no key).
- PvcReminders.tsx:59-73 → notification type (NOTE_TYPE / NOTIFICATION_TYPES) and status are C, no key.
- shared.tsx:711-727 → event-log filters (event type / version / columns built from the records); no master.
- SiteRegister.tsx:227-266 → clearance (pending / cleared, C), state → states, city → cities (existing Category keys, values derived from records today).

