# Dropdown inventory: making input dropdowns admin-editable

Scan date: 2026-12-17. Branch: `super-admin-rbac`. This was a read-only scan of `rbac-fe` and `rbac-be`; no code was changed.

**Paths used below**
- FE paths are relative to `rbac-fe/v2/src/modules/`. Exceptions: `mobile/...` is `rbac-fe/v2/src/mobile/...`, and `@/` is `rbac-fe/src/`.
- BE paths are relative to `rbac-be/src/modules/`.

**What each class means**

| Class | Meaning |
|---|---|
| **A** | Admin can already edit the options: Category master, dak master, Complaint Type master, installation checklists, Company settings, or finance rules. |
| **B** | Pure reference data. Safe to make admin-editable. Where the backend uses `z.enum` or a mongoose `enum`, that check must be replaced by a master lookup. |
| **B\*** | Like B, but one or more values are *reserved* because code checks them (for example `Other`, `Random audit`, `Legal Notice`). The reserved values must be seeded as locked rows. |
| **C** | Must stay fixed. Business logic branches on the exact values: statuses, workflow steps, roles, yes/no, funding model, tax rates, field keys. |
| **R** | Record lookup (sites, franchises, employees, users, roles). This is not a master. It is listed so the inventory is complete. |

"zod enum" in the BE column means the API rejects any value outside the list today.

---

## 0. Dynamic mechanisms that already exist

| Mechanism | BE | FE read path | Admin UI | Notes |
|---|---|---|---|---|
| **Category master** (`categories` collection) | `categories/model.ts:3` `CATEGORY_KEYS` (15 keys); `categories/routes.ts`: GET `/`, GET `/:key`, POST `/:key`, POST `/:key/bulk`, POST `/:key/:code/toggle`, PATCH `/:key/:code`; audit on every write; `requireMasterAccess()` | `useCategories()` in `@/data/network.ts:101` (GET `/categories`); `useCategory(key)` in `finance/lookup.ts:78`; `useOnboardingOptions()` in `@/data/onboardingMasters.ts:25`, which falls back to built-in lists when a key is empty | `sites/hub/Categories.tsx`: one tab per key from `CATEGORY_META` (`@/data/network.ts:34`). It supports add, activate/deactivate, CSV bulk upload and plan SD amount edit. The BE also accepts name/description edits, but there is no UI for them. | The 15 keys are `projectTypes`, `plans`, `siteTypes`, `settlementTypes`, `machineTypes`, `engineerTypes`, `tisCreatedBy`, `banks`, `bankBranches`, `craAgencies`, `vendors`, `states`, `districts`, `cities` and `payeeAccounts`. The key list is itself a zod and mongoose enum, so every new master needs a code change to `CATEGORY_KEYS`. |
| **Dak masters** (`dak_master_values`) | `courier/model.ts:263` `DAK_MASTER_KINDS = courier, documentType`; `courier/routes.ts:31-67`: built-in list plus added values, GET `/courier/masters/:kind`, POST `/courier/masters`. New values typed in the outward form are auto-added. | `operations/daak/sumitFields.ts:127` `dakMasterLoader` and `useDakMasterOptions()`; the `ComboAdd` component (`operations/daak/ui.tsx:259`) offers "+ Add" | Inline only (ComboAdd). There is no list, rename or deactivate screen. | Any user with Postal / Courier Create rights can add values. There is no removal. |
| **Complaint Type master** | `setupcfg` `typeMaster.ts`; `assertComplaintType` validates category and subcategory | `useActiveComplaintTypes`, GET `/complaints/meta` | `setup/config/ComplaintTypes.tsx` | The model to copy. Rows carry behaviour flags (`flmRequired`, `engineerType`, priority, department). |
| **Installation checklists** | GET/PUT `/installations/checklists` (`projects/routes.ts:177`), with per-item `statuses` | `useChecklists()` in `@/data/workflow.ts:326` | `setup/workflow/Checklists.tsx` | Completion logic is keyed by `DONE_STATUSES`/`NA_STATUSES` (`projects/model.ts:102,107`). An admin-invented status counts as "open". |
| **HRMS expense heads** | `hrms/heads.ts` (24 standard heads); server enforces that the head is active (`heads.ts:205`) | GET `/hrms/expense-heads` | `people/hrms/ExpenseMaster.tsx` | — |
| **Company settings** | `settings/model.ts`: banks list (`:51`), bank accounts, `fyOptions` | `finance/company.ts` | `finance/CompanySettings.tsx` | A second, separate banks list. |
| **Finance rules** | `payout/rules` (`tdsRates` etc.) | `payouts/Rules.tsx` | Same | — |
| **Setup config** (`setupcfg`) | SLA rules, escalation contacts and org units are editable **records**. Their *option lists* (`SLA_CATEGORIES`, `SLA_SEVERITIES`, `ESC_CATEGORIES`, `ESC_CHANNELS`, `ORG_TYPES`) are fixed consts, mostly mongoose enums. | — | `setup/config/*` | Insert-only seeding pattern: `SetupSeedMark` (`setupcfg/model.ts`), one marker per collection, defaults never re-inserted after a delete. **Reuse this pattern.** |
| **Closure meta** | GET `/site-closures/meta` serves `CLOSURE_REASONS`, FNF heads and payment modes from consts | `closure/*` | None | Already server-driven, so these are easy to move to a master. |
| **Site meta** (`sitemeta`) | Custom columns and drafts | `SitesList.tsx` column manager | — | Admin config, not reference data. |

---

## 1. Summary counts

### Input-form choice fields in the live web and v2 mobile app

These counts exclude list filters and the legacy `modules/franchiseApp` mock shell.

| Section | Rows | A | B / B\* / B→A | C | R |
|---|---|---|---|---|---|
| Communication (Broadcast, Push, Mail, Postal & Courier) | 47 | 2 | 22 | 13 | 10 |
| Franchise (wizard, dossier, network, KYC, transfer/exit, closure) | 118 | 19 | 52 | 40 | 7 |
| Projects (sites, installation, TIS, progress, project) | 40 | 11 | 6 | 13 | 10 |
| Operations (ALF, cash, calling, EOD, HAMP, RP, WLA, complaints, disputes, workflow, DLR) | 85 | 2 | 28 | 49 | 6 |
| Finance (registers, company settings, payouts) | 104 | 7 | 45 | 50 | 2 |
| Legal | 29 | 0 | 9 | 16 | 4 |
| HR (employee onboarding, HRMS, tasks) | 41 | 1 | 25 | 13 | 2 |
| Identity (access control, roles, ops permissions, security) | 26 | 0 | 0 | 19 | 7 |
| System (setup config, workflow templates, support tickets, report schedules, backup) | 35 | 1 | 6 | 24 | 4 |
| Privacy | 2 | 0 | 0 | 2 | 0 |
| Mobile app (v2 `mobile/`) | 43 | 2 | 14 | 13 | 14 |
| **Total** | **570** | **45** | **207** | **252** | **66** |

- **Legacy `modules/franchiseApp`** (mock shell, still routed from `legacy/classicRoutes.tsx:141`) has about 30 more selects. Almost all are stale copies of v2 lists (§12). Retire the shell instead of migrating it.
- **List-page filters:** about 400 filter dropdowns. They are listed per section at the end (§13). Filters should read the same master as the matching input field, so they need no separate work.

Counting note: the counts are table rows, produced by script from the tables below. A field rendered from one shared definition (for example `InwardFields` for create and edit) is one row. A few rows group sibling fields, such as 3 yes/no pills or the GST recipient block, so the true field count is about 600. Most record lookups (R) are folded into notes under the tables, so R is under-counted (about 120 in reality). Rows marked B→A, about 70, are reference fields that only need wiring to an **existing** master.

### Making things dynamic: the actual work

| Bucket | Fields | Masters |
|---|---|---|
| B fields that move onto an **existing** master (`banks`, `states`, `districts`, `craAgencies`, `machineTypes`, `engineerTypes`, `projectTypes`, `plans`, `vendors`, dak `courier`/`documentType`) | ≈ 70 | 10 existing |
| B fields that need a **new** master | ≈ 135 | ≈ 95 new keys (§14). These collapse to about 60 if the optional merges are accepted. |
| C fields: keep in code | 252 | 0. The labels can still be made editable for a few of them, such as `siteTypes`, but the codes stay fixed. |

---

## 2. Communication

### 2.1 Broadcast, Push, Mail

| # | file:line | Form | Field | Options source | Values (today) | BE validation | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 1 | people/broadcast/BroadcastCompose.tsx:236 | Compose | Type | `B_TYPES` broadcastTypes.ts:51 | Policy Circular, SOP Update, Compliance Alert, Festival Greeting, System Maintenance, Scheme Launch, Training Notice, Announcement | free `max(60)` broadcast/routes.ts:19 | B | → `broadcastTypes` |
| 2 | …BroadcastCompose.tsx:243 | Compose | Priority | `B_PRIORITIES` :49 | Critical, Urgent, Important, Normal | zod enum routes.ts:20; mongoose model.ts:58 | C | service.ts:96 prefixes "[Critical]" |
| 3 | …:250 | Compose | Language | `LANGUAGES` :52 | English, Hindi, English + Hindi, Multi-Lingual | free `max(40)` | B | → `broadcastLanguages` |
| 4 | …:298 | Audience | Staff roles (checkbox) | `STAFF_ROLES` :55 | ROLES minus Franchisee | `z.enum(ROLES)` | R/C | login roles |
| 5 | …:302 | Audience | Departments (checkbox) | `B_DEPARTMENTS` :57 | Management, Administration, Operations, Finance, Projects, Legal, Field Operations, Technical | free array | B | service.ts:26 matches `Employee.department`, so this **must be the same master as employee departments** → `departments` |
| 6 | …:309 | Audience | Franchisees in states | `STATES` :59 (36) | all states/UTs | free array | B | matched to `Franchise.state` → existing `states` |
| 7 | …:286/290 | Audience | All staff / All franchisees (switch) | boolean | — | z.boolean | C | recipient resolution |
| 8 | …:341 | Delivery | Channels | `CHANNELS` :50 | In-App, Email, WhatsApp, SMS, Push, All Channels | zod enum model.ts:8 | C | service.ts:95,97 |
| 9 | …:345 | Delivery | Publish | inline | Instant, Scheduled | zod + mongoose enum | C | scheduler |
| 10 | …:356 | Delivery | Approval level | `APPROVAL_LEVELS` :53 | HOD, Admin, Super Admin | free `max(60)` | B | label only, not enforced → `broadcastApprovalLevels` |
| 11 | people/push/PushNotifications.tsx:381 | Push campaign | Org unit(s) | `ORG_UNITS_LIST` @/data/pushNotifications.ts:24 | 6 hub names | free array routes.ts:80 | B→R | should read setupcfg OrgUnit records. Push topic `unit:<name>` (service.ts:292): a rename breaks subscriptions. |
| 12 | …:391 | Push | Department(s) | `DEPARTMENTS_LIST` :34 | ATM Operations & Logistics, Cheque Clearing & Vault Desk, Legal & Compliance, Finance & Accounts, Franchise Management, IT & Network Operations | free array | B | topic `dept:<name>` → `departments` |
| 13 | …:401 | Push | Designation(s) | `DESIGNATIONS_LIST` :44 | 6 values | free array | B | → `designations` |
| 14 | …:411 | Push | Audience | `AUDIENCE_OPTIONS` :54 | 5 audience labels | free `max(120)` | B\* | topic `audience:<label>`: the stored value must stay stable, so key on the code, not the name → `pushAudiences` |
| 15 | people/email/ComposeDialog.tsx:248 | Compose mail | Priority | `MAIL_PRIORITIES` mailTypes.ts:45 | High, Medium, Normal, Low | zod enum mail/routes.ts:45 | C | service.ts:264 sorts by index |
| 16 | …:255 | Compose mail | Department | `MAIL_DEPTS` :46 | Support, Finance, Legal, Verification, Projects, Sales | free `max(60)` | B | → `departments` (or `mailDepartments`) |
| 17 | people/email/MailRecord.tsx:294 | Mail record | Status | `MAIL_STATUSES` :44 | Open, Pending, Resolved | zod enum | C | status |
| 18 | …:308 | Mail record | Priority | `MAIL_PRIORITIES` | as #15 | zod enum | C | as #15 |
| 19 | …:321 | Mail record | Assign to | employees | — | string | R | |

### 2.2 Postal & Courier (Dak)

`InwardFields` is shared by the create and edit forms. The BE copy of the lists is in `courier/model.ts:3-30` and is served by GET `/courier/meta`.

| # | file:line | Form | Field | Options source | Values (today) | BE validation | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 20 | operations/daak/InwardTab.tsx:68 | Inward | Receiving branch / hub | `DAK_BRANCHES` sumitFields.ts:12 | Delhi Central Hub, Agra Zonal Office, Jaipur Regional Office, Mumbai Headquarters (BKC), Lucknow Operations Hub, Patna Regional Office | free `max(80)` courier/routes.ts:125 | B | → `dakBranches` |
| 21 | …:69 | Inward | Courier / postal mode | `DAK_MODES` @/data/daakData.ts:10 | Courier, Speed Post, Registered Post, Ordinary Post, Hand Delivery | zod enum routes.ts:125; mongoose model.ts:89 | C | docket required for 'Courier' (routes.ts:141,175) |
| 22 | …:70 | Inward | Courier service provider | static `COURIER_OPTIONS` sumitFields.ts:20 | BlueDart, DTDC, Speed Post, Trackon, Professional Couriers, Hand Delivery | free | B→A | **Not wired to the dak `courier` master. Outward is.** Switch it to `useDakMasterOptions('courier')`. |
| 23 | …:82 | Inward | Handled by staff | employees | — | `min(2)` | R | |
| 24 | …:83 | Inward | Internal recipient department | `DAK_DEPARTMENTS` sumitFields.ts:24 | Cheque Clearing Team, Legal & Compliance, ATM Operations & Logistics, Finance & Accounts, Franchise Onboarding Desk | free | B | → `dakDepartments` |
| 25 | …:90 | Inward | Envelope type | `ENVELOPE_TYPES` daakData.ts:12 | Sealed envelope, Tamper-evident bag, Window envelope, Parcel / box, Folder / file, Open document | free | B | → `dakEnvelopeTypes` |
| 26 | …:92 | Inward | Document category | `DOCUMENT_CATEGORIES` sumitFields.ts:26 | 10 (Security Cheque, Franchise Agreement (Stamp Paper), KYC Dossier …, Other Commercial Papers) | `min(2)` | B | merge into dak `documentType` master, or add `dakDocumentCategories` |
| 27 | …:97 | Inward | Cheque included? | boolean | Yes/No | boolean | C | yes/no |
| 28 | …:110 | Inward | Owner | employees | — | free; presence ⇒ status 'Assigned' | R | |
| 29 | …:111 | Inward | Rack / storage location | `RACKS` daakData.ts:16 | 8 (Rack A / Shelf 1 … Legal Cabinet L-2) | free; presence ⇒ 'Stored' | B | → `dakRacks` |
| 30 | …:123 (also :339 on the record) | Inward | Tags (chip picker + custom) | `DAK_TAGS` daakData.ts:15 | Legal, Cheque, Agreement, KYC, Bank, NPCI, Franchise, Site, Urgent, Confidential, Original, Copy | free array | B | → `dakTags` |
| 31 | …:388 | Transfer custody | Hand over to | employees | — | `min(2)` | R | |
| 32 | …:389 | Transfer custody | New storage location | `RACKS` | as #29 | free | B | → `dakRacks` |
| 33 | …:447 | Cheque linking | Drawn-on bank | `CHEQUE_BANKS` sumitFields.ts:32 | 7 banks | free `max(80)` routes.ts:415 | B | → existing `banks` |
| 34 | …:454 | Cheque linking | Link type | `CHEQUE_LINK_TYPES` sumitFields.ts:34 | CONTAINS, REPLACEMENT_FOR, SUPPORTING_DOC | zod + mongoose enum | C | code values |
| 35 | operations/daak/OutwardTab.tsx:217 | Outward | Dispatching branch | `DISPATCH_BRANCHES` = DAK_BRANCHES.slice(0,4) | first 4 of #20 | free | B | → `dakBranches` (with a "dispatch" flag) |
| 36 | …:222 | Outward | Address (chips) | `/courier/addresses` | — | addressId | R | |
| 37 | …:224 | Outward | Courier provider (ComboAdd) | dak master `courier` | 6 built-in + added | free; auto-added routes.ts:289 | **A** | `BY_HAND_COURIERS` (Hand Delivery, By Hand) skip the AWB check (routes.ts:275), so these values are reserved |
| 38 | …:234 | Outward | Dispatching department | `DAK_DEPARTMENTS` (5) | as #24 | **zod enum `DAK_DEPARTMENTS` routes.ts:240 (12 values in BE)** | B | **risk: the BE rejects new values**. Also passed to HRMS expense (routes.ts:262). |
| 39 | …:239 | Outward | Handled by staff | employees | — | resolved via Employee master | R | |
| 40 | …:255 | Outward | Document (ComboAdd) | dak master `documentType` | 15 built-in + added | free; auto-added | **A** | 'Other' is not auto-added |
| 41 | …:269 | Outward | Dispatching an inward dak? | inward IDs | — | optional string | R | |
| 42 | …:284 | Outward | Charges paid by | `PAYER_KINDS` OutwardTab.tsx:35 | Company, Employee (BE also Department) | zod enum `PAID_BY_KINDS` | C | proof / claimant logic (routes.ts:262,276) |
| 43 | …:298 | Outward | Employee who paid | employees | — | string | R | |
| 44 | …:308 | Outward | Cost centre (ComboAdd) | sites + previous values | — | free | R | |
| 45 | …:334 | Outward | Cheque enclosed? | boolean | Yes/No | boolean | C | yes/no |
| 46 | …:86 | Outward cheque rows | Bank name (datalist) | `CHEQUE_BANKS` | 7 banks | free | B | → existing `banks` |
| 47 | …:534 | Outward record | Delivery status | `DELIVERY_STATUSES` daakData.ts:56 | Dispatched, In Transit, Delivered, Returned | zod enum routes.ts:353 | C | POD/reason logic routes.ts:358-368 |

Also noted, but not counted: `daak/AddressTab.tsx:61` and `setup/workflow/AddressMaster.tsx:243` take the State as free text. These are candidates for `states`.

---

## 3. Franchise

`@/data/applications.ts` holds the wizard lists. The application `form` is a free `z.record` (`onboarding/routes.ts:15`); the server only checks `submitErrors` (`onboarding/service.ts:81-175`). So almost no wizard field has a BE enum, and these are the easiest B fields to make dynamic.

### 3.1 Application wizard: unit form (`franchise/wizard/unitSteps.tsx`)

| # | line | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|
| 1 | :38 | State | `o.states` (cat `states`, fallback `STATE_LIST`) | all states | free | A | |
| 2 | :39 | District | cat `districts` | per state | free | A | |
| 3 | :40 | City | cat `cities` + `LOCATIONS` | per district | free | A | `LOCATIONS` fallback is mock data |
| 4 | :41 | Circle / Zone | `LOCATIONS[state].circles` applications.ts:324 | static, 11 states only | free | B | → `circles` (child of state) |
| 5 | :44 | RBI category | `RBI_CATEGORIES` :337 | Metro, Urban, Semi Urban, Rural, NA | free | B | → `rbiCategories` (merge with projects `SITE_CATEGORIES`) |
| 6 | :48 | Site type (shop format) | `SITE_TYPES` :338 | Full Shop, Shop in Shop | free | B | → `shopFormats`. **Not** cat `siteTypes`, which is the funding model. |
| 7 | :49 | TIS type | `TIS_TYPES` :339 | Full TIS, SIS TIS, NO TIS | free | B | → `tisTypes` |
| 8 | :50 | Project type | `PROJECT_TYPES` :340 | WLA Franchise Model | free; copied to `site.projectType` | B→A | wire to existing `projectTypes` |
| 9 | :51 | Business type | `BUSINESS_TYPES` :341 | Individual, Proprietorship, Partnership, Private Limited, LLP, Public Limited | free | C | service.ts:451 copies it to `franchise.entity` only on an exact `ENTITY_TYPES` match; :618 KYC entityType |
| 10 | :52 | Strategy / plan | cat `plans` + static `PLANS` | — | free | A | |
| 11 | :84 | Correspondence state | cat `states` | — | free | A | |
| 12 | :85 | Correspondence district | cat `districts` | — | free | A | |
| 13 | :91 | Bank name | cat `banks` (fallback 44) | — | free | A | |
| 14 | :92 | Branch name | cat `bankBranches` | — | free | A | |
| 15 | :128-130 | L signage / V-SAT / AC ODU | Yes/No | — | free | C | yes/no (3 fields, counted once) |
| 16 | :136 | Power availability | Yes/No | — | free | C | |
| 17 | :137 | Meter type | inline | Permanent, Temporary | free | B | → `meterTypes` |
| 18 | :142 | Shop status | inline | Rented, Owned | free | B | → `premisesOwnership` |
| 19 | :143 | Shutter available | Yes/No | — | free | C | |
| 20 | :177 | ATM table: site type (per row) | inline | Onsite, Offsite | **zod enum franchises/dossier.ts:11** | B | → `atmLocationTypes`; relax the BE enum |
| 21 | :202 | CRA coverage | Yes/No | — | free | C | |
| 22 | :203 | CRA agency | cat `craAgencies` | 7 | free | A | |
| 23 | :209 | WLA settlement bank | cat `banks` | — | free | A | |
| 24 | :210 | WLA branch | cat `bankBranches` | — | free | A | |
| 25 | :221 | Is there an ATM nearby? | Yes/No | — | service.ts:116 | C | service.ts:117-120 |
| 26 | :226 | Confirm: no ATM nearby | Yes/No | — | boolean | C | |
| 27 | :280 | Document checklist status (8 rows) | Yes/No | — | zod enum dossier.ts:13 | C | |
| 28 | :301 | GST / MSME registration | inline | GST, MSME, Both, Not available | free | C | shows/hides fields (:302-316, :370) |
| 29 | wizard/SourceBy.tsx:71 | Sourced by type | inline | Employee, Vendor | free | C | switches the picker |
| 30 | SourceBy.tsx:72 | Sourced by name | employees / cat `vendors` | — | free | A/R | vendor mode = A |

### 3.2 Application wizard: Master / Super Master form (`franchise/wizard/masterSteps.tsx`)

| # | line | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|
| 31 | ApplicationWizard.tsx:417 | Application category | inline | Franchise, Master Franchise, Super Master Franchise | zod enum `APPLICANT_TYPES` routes.ts:38 | C | wizard branching; service.ts:57,306 |
| 32 | :64 | Franchise category | `FRANCHISE_CATEGORIES` :346 | Super Master Franchise, Master Franchise | free | C | ApplicationWizard.tsx:98-117 |
| 33 | :65 | Territory type | `TERRITORY_TYPES` :347 | State, Region / Zone, District, Tehsil / Block | free | B | → `territoryTypes` |
| 34 | :66 | State | cat `states` | — | free | A | |
| 35 | :68 | District | cat `districts` | — | free | A | |
| 36 | :71 | Territory exclusivity | :348 | Exclusive, Non-exclusive, As per Agreement | free | B | → `territoryExclusivity` |
| 37 | :72 | Application source | `APPLICATION_SOURCES` :349 | Direct, Employee, Vendor, Referral, Other | free | C | :73-74, service.ts:130 |
| 38 | :74 | Referred by | employees / cat `vendors` | — | free | A/R | |
| 39 | :90 | Applicant type | `APPLICANT_TYPES_OPTIONS` :350 | Individual, Proprietorship, Partnership, LLP, Pvt. Ltd., Public Ltd., HUF, Other | free | C | `!== 'Individual'` (service.ts:133) |
| 40 | :93 | Business nature | `BUSINESS_NATURES` :351 | 7 incl. Other | free | B | → `businessNatures` |
| 41 | :118 | Gender | `GENDER_OPTIONS` :361 | Male, Female, Other, Prefer not to disclose | free | B | → `genders` |
| 42 | :119 | Marital status | :362 | Married, Single, Divorced, Widowed | free | B | → `maritalStatuses` |
| 43 | :122 | Educational qualification | `QUALIFICATIONS` :360 | Below Class X … Postgraduate and Above (5) | free | B | → `qualifications` |
| 44 | :123/:134 | Computer literacy / financial-services experience | Yes/No | — | free | C | |
| 45 | :149 | Communication address same as permanent? | Yes/No | — | service.ts:147 | C | |
| 46 | :162 | Address state | cat `states` | — | free | A | |
| 47 | :179 | Office ownership | :364 | Own, Rented, Shared | free | B | → `premisesOwnership` |
| 48 | :182 | Investment capacity | `INVESTMENT_RANGES` :365 | 5 ₹ ranges | free | B | → `investmentRanges` |
| 49 | :184 | Estimated monthly income | `INCOME_RANGES` :372 | 5 ₹ ranges | free | B | → `incomeRanges` |
| 50 | :189-193 | Computer / laptop / printer / UPS / internet | Yes/No | — | free | C | |
| 51 | :216 | KYC verification status | :379 | Pending, Verified, Rejected, Resubmission Required | free | B\* | status-like, but nothing branches → `verificationStatuses` |
| 52 | :230 | Bank name | cat `banks` | — | free | A | |
| 53 | :231 | Branch name | cat `bankBranches` | — | free | A | |
| 54 | :233 | Account type | `BANK_ACCOUNT_TYPES` :380 | Current, Savings, Other | free | B | → `bankAccountTypes` |
| 55 | :237 | Cheque facility | :381 | Available, Not Available | free | B | → `chequeFacility` (or keep fixed) |
| 56 | :240 | Bank account verification status | inline | Pending Verification, Verified via Penny Drop, Document Verified, Rejected | free | B\* | → `verificationStatuses` |
| 57 | :275 | Police verification required | Yes/No | — | free | C | |
| 58 | :276 | Police / background verification status | inline | 5 values | free | B\* | → `verificationStatuses` |
| 59 | :337 | Fee / deposit applicable? | Yes/No | — | free | C | |
| 60 | :338 | Payment purpose | `PAYMENT_PURPOSES` :382 | 5 | free | B | → `feePaymentPurposes` |
| 61 | :339 | Payment mode | `PAYMENT_MODES` :389 | NEFT / RTGS, UPI, Cheque, Demand Draft, Net Banking, Other | free | B | → `paymentModes` |
| 62 | :345 | Accounts reconciliation status | inline | 4 values | free | C | validate.ts:204 compares to 'Verified', **which is not an option (latent bug)** |
| 63 | :364 | Final committee decision | :390 | Approved, Rejected, On Hold, Resubmission Required | free | C | validate.ts:205 |
| 64 | :371 | Portal login status | :391 | Active, Inactive, Not Created, Suspended | free | B\* | no branch |
| 65 | :373 | Territory mapping status | :392 | Pending, Mapped, Verified | free | B\* | no branch |
| 66 | :410 | Pre-submission checklist (10 rows) | inline | Yes, No, N/A | free | C | |
| 67 | :416 | Submission status | :393 | Draft, Submitted, Returned, Completed | free | C | validate.ts:206 |

### 3.3 Franchise record dossier edit (`franchise/recordDossier.tsx`)

`DOSSIER_KEYS` fields are free strings (`franchises/model.ts:18-35`).

| # | line | Field | Source | Values | BE | Class | Notes |
|---|---|---|---|---|---|---|---|
| 68 | :81 | State | static `STATES` (11) | — | free | B→A | wire to `states` |
| 69 | :82 | City | `LOCATIONS` | static | free | B→A | `cities` |
| 70 | :83 | Circle / zone | `LOCATIONS` | static | free | B | `circles` |
| 71 | :87 | RBI category | `RBI_CATEGORIES` | as #5 | free | B | |
| 72 | :98 | Site type (radio) | `SITE_TYPES` | as #6 | free | B | |
| 73 | :99 | TIS type | `TIS_TYPES` | as #7 | free | B | |
| 74 | :100 | Project type | `PROJECT_TYPES` | as #8 | free | B→A | `projectTypes` |
| 75 | :101 | Business type | `BUSINESS_TYPES` | as #9 | free | B | dossier copy, no branch |
| 76 | :102 | Plan (radio) | static `PLANS` | Sapphire, Topaz, Emerald | free | B→A | **inconsistent with the wizard (#10)**; wire to `plans` |
| 77 | :124 | Correspondence state | `STATES` | — | free | B→A | |
| 78 | :144 | Shop status | inline | Rented, Owned | free | B | |
| 79 | :161-182 | L-signage, V-SAT, AC ODU, shutter, power, CRA coverage | `YN` | Yes/No | free | C | |
| 80 | :172 | Meter type | inline | Permanent, Temporary | free | B | |
| 81 | :212 | Applicant type (master dossier) | `APPLICANT_TYPES_OPTIONS` | 8 | free | B | dossier copy |
| 82 | :728 | Documents checklist | inline | Yes/No | zod enum | C | |
| 83 | :673 | ATM tables: site type | inline | Onsite, Offsite | zod enum dossier.ts:11 | B | |

### 3.4 Network registration, profile, record, KYC, transfer, exit, Apna App

| # | file:line | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|
| 84 | franchise/networkReg.tsx:311 | Entity type | `ENTITY_TYPES` @/data/network.ts:175 | Individual, Proprietorship, Partnership, LLP, Private Limited, Public Limited, Firm | zod enum netreg/routes.ts:52 | C | `ENTITY_DOCS` decides required docs and GST (netreg/service.ts:37) |
| 85 | :341 | State | static `STATES` (11) | — | `str(60)` | B→A | `states` |
| 86 | :346 | District | `districtsOf` | **returns city names, not districts (bug)** | `str(60)` | B→A | `districts` |
| 87 | :360 | Bank name | `BANK_NAMES` network/model.ts:39 | 7 | `str(100)` | B→A | `banks` |
| 88 | :415 | Reporting manager | `MANAGERS` mock | 10 | `str(100)` | R | should be an employee lookup |
| 89 | :420 | Assigned team | `TEAMS` network/model.ts:38 | CRM North, CRM West, CRM South, CRM East | `str(100)` | B | → `crmTeams` |
| 90 | :464 | Parent type | `PARENT_KINDS[tier]` | SMF, MF, Company, Team Leader | zod enum | C | `ALLOWED_PARENT` |
| 91 | :470 | Parent | franchises / `TEAM_LEADERS` mock | — | `str(40)` | R | |
| 92 | NetworkOnboarding.tsx:353 | Tier | `TIERS` | SMF, MF, FR | zod enum | C | |
| 93 | :360 | Entity type | `ENTITY_TYPES` | 7 | zod enum | C | |
| 94 | :363 | State | `STATES` | — | `str(60)` | B→A | |
| 95 | :373 | District | `districtsOf` | cities (bug) | `str(60)` | B→A | |
| 96 | :382 | Parent mapping | as #90/#91 | — | — | C | |
| 97 | NetworkProfile.tsx:389 | New entity type | `ENTITY_TYPES` | 6 | zod enum requests.ts:190 | C | |
| 98 | :578 | New parent type + parent | `ParentFields` | — | requests.ts:189 | C | |
| 99 | :1034 | New status | `MANAGED_STATUSES` | Active, Inactive, Hold, Suspended, Exited | zod enum `NETWORK_STATUSES` | C | `STATUS_FLOW` |
| 100 | FranchiseRecord.tsx:750 | State | `STATES` | — | free | B→A | |
| 101 | :832 | New status | `STATUS_FLOW` | subset | zod enum | C | |
| 102 | Kyc.tsx:912 | Entity type | local `ENTITY_TYPES` :841 | 9 incl. HUF, Firm, Other | free `max(40)` | B | merge into the single fixed entity list |
| 103 | KycUpload.tsx:216 | Entity type | local :20 | 5 | free | B | as #102 |
| 104 | KycUpload.tsx:195 | Franchise | `/franchises` | — | — | R | |
| 105 | ApnaApp.tsx:528 | Shared status | inline | Not shared, Shared | zod enum apnaapp/routes.ts:51 | C | |
| 106 | StartInstallation.tsx:76/82 | Project / CRM executive | employees | — | `min(1)` | R | |
| 107 | ExitNew.tsx:172 | Tier | `TIERS` | 3 | — | C | |
| 108 | :175 / :223 | Party / receiving party | franchises / TLs | — | — | R | |
| 109 | :209 | Hand over to | `HANDOVER_KINDS` | MF, SMF, Team Leader, Company | zod enum transfers/routes.ts:90 | C | |
| 110 | TransferNew.tsx:276 | Transfer type | `TRANSFER_TYPES` network.ts:523 | 7 | zod enum | C | `TYPE_RULES` |
| 111 | :325 | Transfer scope | `TYPE_RULES` | SMF, MF, FR, Selected Sites, Entire Network | zod enum | C | |
| 112 | :301-387 | Subject / MFs / sites / new parent | records | — | — | R | |

### 3.5 Closure

| # | file:line | Field | Source | Values | BE | Class | Notes |
|---|---|---|---|---|---|---|---|
| 113 | closure/SiteClosure.tsx:255 | Closure reason | `/site-closures/meta` ← `CLOSURE_REASONS` closure/model.ts:11 | 8 (Franchise request … Other) | zod enum closure/routes.ts:89 | B\* | 'Other' reserved (service.ts:70,104) → `closureReasons` |
| 114 | ClosureRecord.tsx:380 | FNF outstanding head | `OUTSTANDING_HEADS` model.ts:31 | ALF outstanding, CLF outstanding, Indent dues, Payout recovery, Other dues | zod enum routes.ts:145 | B\* | 'ALF outstanding' reserved (service.ts:292) → `fnfOutstandingHeads` |
| 115 | :381 | FNF deduction head | `DEDUCTION_HEADS` :32 | Penalty, Damage, Missing equipment, Legal / notice charges, Other | zod enum | B | → `fnfDeductionHeads` |
| 116 | :411 | FNF payment mode | `FNF_PAYMENT_MODES` :33 | NEFT, RTGS, IMPS, UPI, Cheque, Adjustment, Nil | zod + mongoose enum | C | 'Nil' and `UTR_MODES` logic |
| 117 | :329 | Courier (cheque return) | `/courier/meta` (dak master) | — | free | A | |
| 118 | :91 | Pick cheques | cheque records | — | — | R | |

The section total of 112 in §1 counts the multi-field rows #15/#44/#50/#79 once each and leaves out the record-lookup duplicates.

---

## 4. Projects (sites, installation, TIS, progress)

| # | file:line | Form | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 1 | sites/SiteCreate.tsx:182 | Add site | Franchise | franchises | — | `str` | R | |
| 2 | :198 | Add site | Project type | cat `projectTypes` | HPY, XYZ, BANK | free `max(40)` sites/routes.ts:35 | A | |
| 3 | :204 | Add site | Plan | cat `plans` | Silver, Gold, Platinum (seed) | free | A | |
| 4 | :210 | Add site | Site type (funding model) | cat `siteTypes` by **code** | FFM, SF, CRA, BM | **zod enum sites/routes.ts:37** | **C** (the UI is A) | **Top risk.** The admin can add a code that the API then rejects. More than 11 BE branches: cbr/shared.ts:15, opsintel/shared.ts:25, finance/clfLimit.ts:26, forecast/routes.ts:88, payout/common.ts:128, payout/business/service.ts:40, payout/monthly/service.ts:69, complaints/model.ts:35, eod/monthly.ts:168, phases/operations2.ts:112, onboarding/service.ts:308. Allow label edits, lock the codes. |
| 5 | :216 | Add site | ATM machine type | cat `machineTypes` | NCR, Perto, CRM | free | A (B\*) | BE branches on 'CRM' (eod/monthly.ts:94,168), so 'CRM' must be locked |
| 6 | :231 | Add site | State | static `STATES` (10) | — | free | B→A | `states` exists but is not wired |
| 7 | :237 | Add site | District | `LOCATIONS[state].cities` | — | free | B→A | `districts` |
| 8 | TabDetails.tsx:128 | Edit | Project type | cat | — | free | A | |
| 9 | :134 | Edit | Plan | cat | — | free | A | |
| 10 | :140 | Edit | Funding model | cat `siteTypes` | FFM, SF, CRA, BM | zod enum | C | see #4 |
| 11 | :146 | Edit | Machine type | cat | — | free | A | as #5 |
| 12 | :158 | Edit | State | `STATES` | — | free | B→A | |
| 13 | sites/hub/AccountMapping.tsx:216 | Account mapping | Account / settlement type | cat `settlementTypes` code | WLA, AXIS, ICICI | free | A / codes C | codes are checked at AccountMapping.tsx:221, cbr/engine.ts:65 ('WLA') and finance/iciciSr/index.ts:56 ('ICICI') |
| 14 | TabAccount.tsx:287 | Map account | Account type | cat `settlementTypes` | — | free | A | as #13 |
| 15 | :339 | Settlement status change | New status | inline | Active, Pending, Stopped | zod + mongoose enum | C | maker-checker sites/service.ts:182 |
| 16 | :164 | Settlement cell (local mode) | Status | inline | same | — | C | |
| 17 | hub/EngineerMapping.tsx:129 | Assign | Engineer | `ENGINEERS` mock | ENG-101… | `str` | R | hard-coded mock list |
| 18 | :143 | Assign | Engineer type | cat `engineerTypes` | ATM, UPS, Network | free | A | |
| 19 | TabPeople.tsx:177 | Assign engineer | Engineer type | derived from `ENGINEERS` | ATM, UPS, Network | — | B→A | use `engineerTypes` |
| 20 | :186 | Assign | Engineer / RM | mocks | — | — | R | |
| 21 | hub/ManagerMapping.tsx:156 | Map | Manager | `MANAGERS` mock | — | — | R | |
| 22 | hub/StaffMapping.tsx:282 | Change | New mapping type | `ALLOWED[tier]` | SMF, MF, Team Leader, Company | zod enum `PARENT_KINDS` | C | **FE and BE disagree on the allowed parents** |
| 23 | :294 | Change | New parent | records | — | — | R | |
| 24 | TabProgress.tsx:115 | Step | Status | `STEP_STATUSES` network.ts:286 | Not Started, Pending, In Progress, Email Submitted, Completed, On Hold | zod enum | C | sites/service.ts:335, projects/service.ts:98 |
| 25 | :142 | Step | Assigned to | `DEPT_USERS` mock | — | free | R | |
| 26 | TabProject.tsx:255 | Edit project | Site category | `SITE_CATEGORIES` @/data/projects.ts:40 | Metro, Urban, Semi-Urban, Rural | **zod enum projects/routes.ts:98** | B | → `rbiCategories` (shared with franchise #5); relax the enum |
| 27 | :311 | Change ownership | Field | inline | Project Executive, Site Owner | zod enum | C | |
| 28 | :321 | Change ownership | New executive | `/installations/executives` | — | — | R | |
| 29 | TabTis.tsx:110 | TIS | Created by | cat `tisCreatedBy` | Franchise (FR), Master Franchise (MF), WLA Operator, Other | free | A (B\*) | code `OTHER` reveals the name field (TabTis.tsx:20), so lock it |
| 30 | :135 | TIS | Site model | inline | Back Room, Cabinet | zod + mongoose enum | C | `tisWorksFor` (sites/model.ts:52) |
| 31 | :153 | TIS works | Work status | `TIS_WORK_STATUSES` | Pending, In Progress, Completed, N/A | zod enum | C | |
| 32 | Lifecycle.tsx:146 | Ops takeover | Checklist (checkboxes) | `CHECKS` | 6 keys | z.record | C | all must be ticked |
| 33 | installation/InstallationRecord.tsx:269 | Start | Project executive | employees | — | — | R | |
| 34 | :275 | Start | CRM executive | employees | — | — | R | |
| 35 | :583 | Stage 4 | ATM machine make | `ATM_MAKES` :530 | NCR, Perto, CRM (Cash Recycler Machine), Hitachi, Diebold Nixdorf, Hyosung, Other | free; copied to `site.modelNo` | B | merge with `machineTypes`, or add `atmMakes` |
| 36 | :588 | Stage 3/4 | Checklist item status | `/installations/checklists` | per item | checked against config | A (B\*) | `DONE_STATUSES`/`NA_STATUSES` projects/model.ts:102 |
| 37 | :691 | Stage 5 | Tech live | inline | Pending, Live | zod enum | C | |
| 38 | :700 | Stage 5 | Cash live | inline | Pending, Live | zod enum | C | |
| 39 | :1042 | Reassign | Role | inline | executive, crmExecutive | zod enum | C | |
| 40 | :1048 | Reassign | New assignee | employees | — | — | R | |

---

## 5. Operations

### 5.1 ALF, forecast, calling, cash, CBR, funding change

| # | file:line | Form | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 1 | operations/FundingChangePanel.tsx:425 | Funding change | New funding model | `TYPES` :326 | FFM, SF, BM, CRA | zod enum sites/fundingChange.ts:175 | C | decides CBR vs Cash Loading everywhere |
| 2 | operations/shared.tsx:202 | Ack block (radio) | Ack language | inline | English, Hindi | zod + mongoose enum cbr/shared.ts:30 | C | ACK_TEXT keyed by language |
| 3 | alf/AlfForm.tsx:125 | ALF request | Franchise | SF sites | — | — | R | |
| 4 | alf/AlfForm.tsx:183 | ALF request | Purpose | `ALF_PURPOSES` @/pages/operations/alf/alfData.ts:15 | High weekend / festival demand, Delayed settlement credit, Cash-out risk (low cassette balance), Salary-day demand, Bank holiday buffer, Other | **zod enum alf/routes.ts:13** | B | → `alfPurposes` |
| 5 | alf/AlfForecastSheet.tsx:332 | ALF forecast | ALF type | `ALF_TYPES` :21 | Monthly, Weekend | zod + mongoose enum (Monthly, Weekend, Weekly) | C | `ALF_MAX_DAYS` forecast/model.ts:53 |
| 6 | :340 | ALF forecast | Requested to | `REQUESTED_TO` :22 | HPY, Bank | zod enum forecast/routes.ts:24 | B | email subject only → `alfRequestedTo` |
| 7 | alf/AlfRegister.tsx:572 | Recovery | Type | inline | Recovery, Adjustment | zod enum | C | |
| 8 | :584 | Recovery | Against CL record | records | — | — | R | |
| 9 | business/AlfForecast.tsx:387 | Older ALF forecast | ALF type | inline | Monthly, Weekly | zod enum | C | **mismatch with #5** (Weekend vs Weekly) |
| 10 | business/BmCashForecast.tsx:401 | Cash forecast | CRA feasibility | `CRA` :24 | CMS, SIS, Writer, Brinks, Other | **zod enum `CRA_OPTIONS` forecast/routes.ts:15** | B→A | → existing `craAgencies`. The names differ from the category ("CMS" vs "CMS Info Systems"). |
| 11 | business/common.tsx:80 | Cash forecast | Forecast kind (segmented) | inline | BM, SF, FFM, ALF | zod enum | C | |
| 12 | business/SiteExpenses.tsx:354 | BM site expense | Expense category | `EXPENSE_HEADS` @/data/payout.ts:44 | Rent, Electricity Bill, Housekeeping, Staff Expenses, Partner Share, Other Expenses | zod + mongoose enum | C | `MANDATORY_HEADS`, 'Rent' skip (payout/business/service.ts:250) |
| 13 | :363 | BM site expense | Payment mode | `MODES` :25 | Bank Transfer, UPI, Cash, Cheque, NEFT / RTGS | BE enum has no 'NEFT / RTGS'; not sent on create | B | **mismatch** → `paymentModes` |
| 14 | calling/CallingModule.tsx:499 | Add ATM to calling | Purpose / topic | `CALL_PURPOSES` :24 | Monthly EOD, Counter Slip, EOD Reconciliation, Pending Documentation, Cash Loading (WLA), Settlement / Payout, CBR Data Update, HAMP Status, Security Deposit, Account Mapping … (22) | **zod + mongoose enum calling/model.ts:55** | B | → `callPurposes` |
| 15 | :521 | Add ATM | Site type | inline | FFM, SF | zod enum | C | |
| 16 | :319 | Row edit | Site type | inline | FFM, SF | zod enum | C | |
| 17 | :337 | Row edit | Call status | inline | Connected, Not Connected | zod enum | C | tile aggregation calling/routes.ts:120 |
| 18 | cash/CashForm.tsx:262 | CBR / cash loading | Box type (segmented) | `BOX_TYPES` | Axis Indent, WLA Account | zod + mongoose enum | C | cbr/engine.ts:65 |
| 19 | :269 | CBR / cash loading | CRA / MF name | `CRA_OPTIONS` cash/extras.ts:46 | CMS Info Systems, Writer Safeguard, SIS Prosegur, Brinks India, FR | free `max(80)` | B→A | → `craAgencies` ('FR' = self-loading) |
| 20 | cash/CashRecord.tsx:421 | Correction | Field | `CORRECTABLE` | field keys | zod enum | C | |
| 21 | cash/CashRegister.tsx:565 | Summary | Funding model | inline | CBR, Cash Loading | — | C | |
| 22 | cash/CashOverview.tsx:441 | SF checklist (local only) | Machine type | `SF_MACHINE_TYPES` | NCR, Perto, CRM | no BE | B→A | `machineTypes` |
| 23 | :469 | SF checklist | Status | `SF_STATUS_OPTIONS` | Email Done, Email Not Done but CBR Updated, FR Wrong Feeding, Counter Not Received, Discussion Pending at FR End, Manually can add by setup | no BE | B | → `opsChecklistStatuses` |
| 24 | :383 | SF checklist row edit | Status | same | — | no BE | B | |
| 25 | cbr/EodSummary.tsx:284 | Counter clear | ATM ID | records | — | — | R | |

### 5.2 EOD, HAMP, RP rolls, WLA, TDS, indent, ops intel

| # | file:line | Form | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 26 | eod/EodForm.tsx:224 | New CRM EOD | Purpose | `EOD_PURPOSES` @/data/eodStore.ts:44 | Cash Audit, Cash Loading, Monthly Cash Audit EOD, Routine EOD, Remote Support, Machine Installation, … (16) | zod + mongoose enum eod/model.ts:157 | C | `CASH_AUDIT_PURPOSES` decides the EOD type. Could become B with an `isCashAudit` flag on the master row. |
| 27 | :233 | New EOD | Cash audit reason | `AUDIT_REASONS` eodStore.ts:30 | Cash jam during cash loading, … Random audit, Other operational requirement / dispute (7) | **zod enum eod/routes.ts:32** | B\* | 'Random audit' and the `Other…` prefix are reserved (service.ts:123) → `eodAuditReasons` |
| 28 | :311 | New EOD | Site type | inline | FFM, SF | zod enum | C | ledger choice |
| 29 | eod/EodRecord.tsx:482 | Correction | EOD category | `EOD_CATEGORIES` :25 | Routine Clearance, Cash Jam, Dispute, Reconciliation, Balance Difference, Other | **zod enum** | B | → `eodCategories` |
| 30 | :482 | Correction | Audit reason | `AUDIT_REASONS` | as #27 | zod enum | B\* | |
| 31 | eod/common.tsx:74 | Mark EOD done | ATM | records | — | — | R | |
| 32 | eod/MonthlyEod.tsx:972 | Monthly EOD | Funding type | `FUND_TYPES` | FFM-CRM, FFM-ATM, SF-CRM, SF-ATM | zod enum | C | |
| 33 | :994 | Monthly EOD | Month & year | hard-coded `MONTH_OPTIONS` | 5 months | zMonth | C | should be generated |
| 34 | :614 | Correct value | Field | inline | closing, loaded, dispensed | zod enum | C | |
| 35 | :146 | Monthly EOD | FFM / SF toggle | `FUNDS` | — | — | C | |
| 36 | hamp/HampReport.tsx:151 | HAMP | ATM / CRM tab | inline | ATM, CRM | zod enum | C | |
| 37 | :395 | Add HAMP row | Status | `HAMP_STATUS_OPTIONS` @/data/hampReport.ts:8 | Hamp Updated, HAMP Not Open, FR Wrong Feeding, Counter Not Received, Discussion Pending at FR End, Manually can add by setup | free `max(80)` | B\* | the KPI counts 'Hamp Updated', so lock it → `opsChecklistStatuses` |
| 38 | :276 | HAMP row edit | Status | same | — | free | B\* | |
| 39 | rprolls/RpRollsEntry.tsx:248 | RP roll | ATM | records | — | — | R | |
| 40 | :263 (+ RpRollsList.tsx:611) | RP roll / dispatch | Machine type | `RP_MACHINE_TYPES` @/data/rpRolls.ts:40 | NCR, CRM, Perto | **zod + mongoose enum opsintel/model.ts:62** | B→A | `machineTypes`. The BE maps the Site Master value by exact match (routes.ts:157). |
| 41 | :287 | RP roll | Hub location | `HUB_LOCATIONS_LIST` :133 | 10 (MAINPURI - MCRM1943 …) | free | B | → `hubLocations` |
| 42 | :297 | RP roll | State | `STATES_LIST` (12, upper case) | — | not sent (dead field) | B→A | `states`, or drop the field |
| 43 | :313 (+ RpRollsList.tsx:603) | RP roll / dispatch | Logistics company | `COURIER_LIST` :119 | DTDC, Blue Dart, Delhivery, India Post, Speed Post, Professional Couriers, Trackon, Ekart, Ecom Express, Tirupati Courier, Other | free | B→A | dak `courier` |
| 44 | :325 (+ RpRollsList.tsx:606) | RP roll / dispatch | Status | `RP_API_STATUSES` | Delivered, In Transit, Dispatched, Out for Delivery, Pending, Delayed, RTO | zod enum | C | |
| 45 | tds/TdsUpload.tsx:128 / wla/WlaUpload.tsx:112 | Upload | Month | computed | — | zMonth | C | calendar (2 fields) |
| 46 | tds/TdsUpload.tsx:113, wla/WlaUpload.tsx:97, txn/TxnEntry.tsx:154, wlaindent/WlaIndent.tsx:396 | Upload / indent | ATM | AtmSearch | — | — | R | 4 fields |
| 47 | wlaindent/WlaIndent.tsx:404 | WLA indent | WLA (datalist) | GET `/wla-indents/options` (HPY + used values) | HPY … | free | B | → `wlaOperators` |
| 48 | intel/ComplaintMaster.tsx:71 | Complaint category (mock mode) | Department | `DEPARTMENTS` @/data/complaints.ts:31 | HD Team, Field Service, Network Operations, Cash Management, Vendor Management | zod enum | C | `ESCALATION_MATRIX` |
| 49 | :79 | same | Assignment team | inline | CRM, Field | — | C | |
| 50 | :94 | same | Default priority | `PRIORITIES` | Critical, High, Medium, Low | zod enum | C | SLA hours |

### 5.3 Complaints and disputes (`service/`)

| # | file:line | Form | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 51 | service/complaints/CreateComplaint.tsx:850 | Create | Reporting authority | `REPORTING_AUTHORITIES` | Franchise (by App), CRM Executive (by CRM), Field Officer (by App) | zod enum | C | channelFor; APP_AUTHORITIES |
| 52 | :873 | Create | Issue category / type | Complaint Type master | — | `assertComplaintType` | **A** | |
| 53 | :903 | Create | FLM status | inline | Done, Not Done | zod enum | C | |
| 54 | :922 | Create | Concerned department | `DEPARTMENTS` complaints/model.ts:9 | 5 | zod + mongoose enum | C | escalation matrix keyed by department |
| 55 | :940 | Create | Complaint status | inline | Open, Close | — | C | |
| 56 | :946 | Create | Assignment team | inline | CRM, Field | **not in the BE body (dropped)** | C | |
| 57 | dialogs.tsx:245 | Add action | Action type | `ACTIONS` :160 → kind | 8 labels → Engineer, Field, Note, Visit, Spare, Vendor | zod enum `UPDATE_KINDS` | C | franchise users: 'Note' only |
| 58 | :252 / :551 | Add action / Resolve | Sub-status | `SUB_STATUSES` | New … Resolved (8) | zod enum | C | |
| 59 | :263 | Add action | ATM impact | `IMPACTS` | Down, Degraded, None | zod enum | C | downtime |
| 60 | :373/:387 | Edit | Category / sub-category | type master | — | string | A | |
| 61 | :394 | Edit | Priority | `PRIORITIES` | 4 | zod enum | C | SLA |
| 62 | :401 | Edit | Department | as #54 | — | zod enum | C | |
| 63 | :408 / :561 | Edit / Resolve | Component (replaced) | `COMPONENTS` complaints/model.ts:51 | 10 (UPS battery · Exide 12V 42Ah …) | free | B | → `atmComponents` (`DEFAULT_COMPONENT` uses an index; switch it to a code) |
| 64 | :544 | Resolve | Outcome | `OUTCOMES` | Resolved, Partially resolved, Not resolved | zod enum | C | |
| 65 | :701 / :718 | Submit draft | Authority / FLM | as #51 / #53 | — | zod enum | C | |
| 66 | record-dialogs.tsx:287 | Add dependency | Kind | inline | vendor, spare | local | C | |
| 67 | disputes/CbForm.tsx:271 | Chargeback | Funding type | inline | FFM, SF | — | C | |
| 68 | :195 | Chargeback | Send status | `SEND_STATUS` | Send, DONE, Pending | zod enum | C | |
| 69 | :204 | Chargeback | Nature of incident (combo, add for the session only) | `NATURES_OF_INCIDENT` + 3 | 6 | free `max(120)` | B\* | `SF_NATURE_OF_INCIDENT` is reserved → `cbNatureOfIncident` |
| 70 | :214 | Chargeback | Error description (combo) | `ERROR_DEFAULT` :19 | POWER INTERRUPTION D TRXN STATUS JAM, TRXN STATUS JAM, SHUTTER OPEN TIMEOUT, PARTIAL CASH DISPENSED, NETWORK TIMEOUT / COMM FAIL, CARD RETRACTED / PURGE ERROR | free (joined into the reason) | B | → `cbErrorDescriptions` |
| 71 | CbImport.tsx:190/236 | Import | Source | inline | NPCI, Bank | zod enum | C | auto-detect |
| 72 | CbRecord.tsx:402 | Financial review | Decision | `REPORT_DECISIONS` | 4 | zod enum | C | `startsWith('Representment')` |
| 73 | :452 | Bank follow-up | Bank status | inline | Under review, Clarification sought, Pre-arbitration, Decision received | free | B | → `cbBankStatuses` |
| 74 | :467 | Close | Outcome | `CB_OUTCOMES` | Won — representment accepted, Lost — chargeback debited, Partially accepted, Withdrawn by issuer | **zod enum chargeback.ts:416** | B | → `cbOutcomes` |
| 75 | :667 | Verify data | Funding model | inline | Full Funding, Self Funding, Business Model, CRA | **not accepted by the BE (dropped)** | C | |
| 76 | :738 | Evidence | Txn confirmation | `TXN_CONFIRMATIONS` | Successful — cash dispensed, Failed — cash not dispensed, Partial dispense, Not sure — see EOD | **zod enum chargeback.ts:225** | B | → `cbTxnConfirmations` |
| 77 | :752 | Evidence | Evidence kind | `EVIDENCE_KINDS` | 4 | — | C | required kinds chargeback.ts:232 |
| 78 | FtdForm.tsx:337 | Failed-txn dispute | Machine type | inline | ATM, CRM | z.string | C | 'CRM' branches |
| 79 | :344 | FTD | TXN type | `FTD_TXN_TYPES` | Withdrawal - Card, Withdrawal - UPI, Deposit - Card, Deposit - UPI, Balance Enquiry | **zod enum ftd.ts:35** | B | → `ftdTxnTypes` |
| 80 | FtdRecord.tsx:305 | Log response | Response from | `RESPONSE_FROM` | Bank, NPCI, Recipient, Customer | **zod enum** | B | → `ftdResponseFrom` |
| 81 | :364 | Resolve | Outcome | `FTD_OUTCOMES` | 5 | **zod enum** | B | → `ftdOutcomes` |

### 5.4 Workflow and reports

| # | file:line | Form | Field | Source | Values | BE | Class | Notes |
|---|---|---|---|---|---|---|---|---|
| 82 | workflow/WorkflowTasks.tsx:576 | Simulate event | Module | `WF_MODULES` (FE 19, BE 21) | — | zod enum | C | **FE/BE drift** |
| 83 | :582 | Simulate | Event | `WF_EVENTS` | 10 | zod enum | C | |
| 84 | :609 | Simulate | Priority | `PRIORITIES` | Low, Medium, High, Critical | zod enum | C | |
| 85 | reports/financial/DlrEditor.tsx:126 | DLR3 row | Denomination | `DENOS` | 100, 200, 500 | `DLR3_DENO_ORDER` reports/mis.ts:199 | C | sort/uniqueness key |

Record lookups that are not listed as rows: `WorkflowTasks.tsx:390`, `:600`; complaint owners `dialogs.tsx:85/142/292/792`, `record-dialogs.tsx:141`, `AssetsDashboard.tsx:584/603`; `FtdRecord.tsx:341`; `CreateComplaint.tsx:851/954`; `AlfRegister`; `operations/daak/ui.tsx:39` persona.

---

## 6. Finance (registers, company settings, payouts)

All finance registers are defined in `finance/registers.tsx` and rendered by `RecordForm.tsx`. The BE paths below are under `finance/`.

### 6.1 Registers

| # | registers.tsx line | Register | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 1 | :402 | SD | Vendor category | cat `payeeAccounts`.category | HPY + … | free | A | |
| 2 | :403 | SD | Payee bank | `BANK_NAMES` (10) lookup.ts:131 | HDFC Bank, State Bank of India, ICICI Bank, Punjab National Bank, Axis Bank, Bank of Baroda, Kotak Mahindra Bank, Canara Bank, Union Bank of India, IndusInd Bank | free | B→A | `banks` |
| 3 | :404 | SD | HPY / vendor account no. | cat `payeeAccounts` | — | free | A | |
| 4 | :408 | SD | FR bank name | `BANK_NAMES` | — | free | B→A | |
| 5 | :411 | SD | Payment type | `SD_PAYMENT_TYPES` :209 | NEFT, RTGS, IMPS, Cheque, UPI, Direct Transfer, Cash | zod enum sd/index.ts:41 | C | Cash rules (sd/index.ts:104,106) |
| 6 | :414 | SD | Deposit category | `DEPOSIT_CATEGORIES` :210 | Security Deposit, Refundable Deposit, Additional Deposit, Top-up Deposit | **zod enum** | B | → `depositCategories` |
| 7 | :421 | SD | SD plan | cat `plans` | — | amount checked | A | |
| 8 | :518 | CLF | HPY code | distinct values | — | — | R | |
| 9 | :526 | CLF | CLF count | `CLF_STATUS` | 1st … 10th | zod enum | C | ordinal |
| 10 | :528 | CLF | Payment type | `CLF_PAYMENT_TYPES` :213 | NEFT, RTGS, IMPS, UPI, Axis Indent, ICICI SR | **zod enum clf/index.ts:13** | B | → `paymentModes` (CLF subset) |
| 11 | :531 | CLF | Settlement bank | `CLF_BANKS` (11, with duplicates) | Axis Indent, WLA Account, ICICI SR, HDFC, SBI, … | free | B | the list mixes channels and banks → `settlementChannels` + `banks` |
| 12 | :561 | CLF | Bank | `BANK_NAMES` | — | free | B→A | |
| 13 | :679 | GST invoice | Financial year | computed | — | zFy | C | |
| 14 | :695 | GST invoice | GST rate | `GST_RATES` | 0, 5, 12, 18, 28 | z.union literals | C | tax maths |
| 15 | :696 | GST invoice | Inter-state | bool | — | — | C | |
| 16 | :716 | GST invoice | Status | `INVOICE_STATUSES` | Pending at Franchise, Pending at Team, Approved | zod enum | C | |
| 17 | :796 | GST mapping | GST status | inline | Applicable, Not Applicable | zod enum | C | |
| 18 | :814 | GST mapping | State / jurisdiction | `STATES` (16) financeGst.ts:36 | — | free | B→A | `states` |
| 19 | :816 | GST mapping | Place of supply | `STATES` | — | free | B→A | |
| 20 | :817 | GST mapping | Registration type | `REGISTRATION_TYPES` | Regular Taxpayer, Composition Scheme, SEZ Unit / Developer, Consumer / Unregistered | zod enum | C | gst/index.ts:97, monthly.ts:172 |
| 21 | :818 | GST mapping | Filing frequency | `FILING` | Monthly (GSTR-1 & 3B), Quarterly (QRMP Scheme) | **zod enum** | B | → `gstFilingFrequencies` |
| 22 | :819/:821 | GST mapping | CGST / SGST rate | `SGST_RATES` | 0, 2.5, 6, 9, 14 | number | C | tax |
| 23 | :822 | GST mapping | IGST rate | `GST_RATES` | — | number | C | |
| 24 | :836-841 | GST recipient block | Place of supply / registration type / filing / rates | same consts | — | — | B→A / C / B / C | counted once with #18-23 |
| 25 | :851 | GST mapping | Bank name | `BANK_NAMES` | — | free | B→A | |
| 26 | :860 | GST mapping | Verification status | `VERIFICATION` | Verified, Pending Verification, Discrepancy, Suspended | zod enum | C | |
| 27 | :924 | Settlement mapping | Account type (tabs) | `MAPPING_TYPES` | WLA, Axis Indent, ICICI | zod enum | C | maps to the site account type |
| 28 | :940 | Settlement mapping | Bank name | `BANK_NAMES` | — | free | B→A | |
| 29 | :961 | Settlement mapping | Address state | `STATES` | — | free | B→A | |
| 30 | RecordForm.tsx:457/478 | Vendor KYC table | Document type | inline | PAN Card, Aadhaar No., Voter ID, Passport | free | B | → `financeDocTypes` |
| 31 | :974 (RecordForm.tsx:383) | Settlement docs (WLA) | Document type | inline | Cancelled Cheque, Bank Statement, PAN Card, Aadhaar Card, Manager Verification Letter | free | B | → `financeDocTypes` |
| 32 | :975 | Settlement docs (Axis/ICICI) | Document type | inline | Cancelled Cheque Copy, Bank Statement Copy, PAN Card Copy | free | B | |
| 33 | :1075 / :1080 | A/C change | Existing / new bank | `BANK_NAMES` | — | free | B→A | 2 fields |
| 34 | :1084 | A/C change | Document type | inline | Cancelled Cheque, Bank Statement, PAN Card Copy, Passbook Copy, Branch NOC Letter | free | B | |
| 35 | :1138 | Account opening | Current account type | `OPENING_TYPES` | Individual, Firm Name | free | B | → `accountOpeningTypes` |
| 36 | :1145 | Account opening | Bank | `BANK_NAMES` | — | free | B→A | |
| 37 | :1159 | Account opening | Status | `ACC_STATUS` | Active, In Process, On Hold | zod enum | C | |
| 38 | :1164 | Account opening | Document type | inline | Application Form, KYC Documents, PAN Card, Aadhaar Card, Firm Registration, Cancelled Cheque, Other | free | B | |
| 39 | :1201 | Settlement bank | Bank | `BANK_NAMES` | — | free | B→A | |
| 40 | :1206 | Settlement bank | Account type | `BANK_ACCOUNT_TYPES` | Nodal, Escrow, Current, Virtual | **zod enum** | B | → `settlementAccountTypes` |
| 41 | :1208 | Settlement bank | Settlement cycle | `CYCLES` | T+0 (Instant), T+1 (End of Day), T+2 (Batch) | **zod enum** | B | → `settlementCycles` |
| 42 | :1209 | Settlement bank | Bank status | `BANK_STATUSES` | Active, Primary Nodal, Standby, Under Audit | zod enum | C | |
| 43 | :1274 | Payout account | Bank | `BANK_NAMES` | — | free | B→A | |
| 44 | :1279 | Payout account | Account type | inline | Savings, Current | **zod enum** | B | → `bankAccountTypes` |
| 45 | :1286 | Payout account | Document type | inline | Cancel Cheque, Bank Statement, Passbook, PAN Card, Email Confirmation PDF | free | B | |
| 46 | :1334 | TDS compliance | Section | `SECTIONS` | 194N, 194C, 194J, 194H | **zod enum** | B | → `tdsSections` (statutory; no calculation) |
| 47 | :1335 | TDS compliance | FY | computed | — | regex | C | |
| 48 | :1343 | TDS compliance | TDS rate | inline | 1, 2, 5, 10 | number ≤30 | C | calculation. Could reuse `rules.tdsRates` (A). |
| 49 | :1346 | TDS compliance | Form 15G/15H | `FORM15G` | 4 | zod enum | C | |
| 50 | :1347 | TDS compliance | Compliance status | `COMPLIANCE` | 4 | zod enum | C | |
| 51 | :1406 / :1497 | Salary / staff expense | Employee | `/employees/picker` | — | — | R | 2 fields |
| 52 | :1410 | Salary | FY | computed | — | — | C | |
| 53 | :1411 | Salary | Month | `MONTHS` | Jan–Dec | zod enum | C | |
| 54 | :1442 | Salary | Bank | `BANK_NAMES` | — | free | B→A | |
| 55 | :1445 (+ RegisterList.tsx:568) | Salary | Payment status | `SAL_PAY` | Pending, Paid, On Hold | zod enum | C | |
| 56 | :1501 | Staff expense | Expense category | `EXPENSE_CATEGORIES` | Travel & Conveyance, Food & Meals, Lodging & Hotel, Fuel & Mileage, Office Supplies, Client Entertainment, Mobile & Internet, Miscellaneous | **zod enum staffexpense/index.ts:13** | B | → `staffExpenseCategories`, or merge with the HRMS expense heads (A) |
| 57 | :1523 | Staff expense | Bank | `BANK_NAMES` | — | free | B→A | |
| 58 | :1526 | Staff expense | Payment status | `EXP_PAY` | Pending, Approved, Paid, Rejected | zod enum | C | |
| 59 | :1587 | Overage | Payment type (combo + Other) | `OVERAGE_TYPES` | ALF, Overage, Shortage, Difference Amount, CMT Amount | free; BE `/options` exists but is not used | B | → `overagePaymentTypes` |
| 60 | :1602 | Overage | Bank | `BANK_NAMES` | — | free | B→A | |
| 61 | :1611 | Overage | Payment mode | `OVERAGE_MODES` | UPI, NEFT, RTGS, IMPS, Net Banking, Cheque, Cash, Other | zod enum | C | Cash rules (overage/index.ts:85) |
| 62 | :1681 | ICICI SR | Status | `SR_STATUSES` | Raised, Credited, Rejected | zod enum | C | |
| 63 | :1687 | ICICI SR | Bank | `BANK_NAMES` | — | free | B→A | |

### 6.2 Other finance screens

| # | file:line | Field | Source | Values | BE | Class | Notes |
|---|---|---|---|---|---|---|---|
| 64 | finance/CompanySettings.tsx:267 | State | `STATES` (16) + `STATE_CODES` | — | free | B→A | `states` needs a GST state-code column |
| 65 | :327 | Bank (accounts table) | Company settings banks | 8 | free | A | second banks list; unify with `banks` |
| 66 | :355 | Account purpose | `ACCOUNT_PURPOSES` company.ts:9 | Payout source, Operations, Collections, Settlement, Other | zod + mongoose enum | C | 'Payout source' (company.ts:100) |
| 67 | FinanceControls.tsx:99/:102 | Verify / approve roles | ROLES | — | zod enum | C | |
| 68 | FinanceOverview.tsx:312 | PAN group decision | inline | Verified, Rejected | zod enum | C | |
| 69 | GstEngine.tsx:166 | Data source | inline | payout, upload | UI | C | |

### 6.3 Payouts

| # | file:line | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|
| 70 | payouts/AccountRecord.tsx:368 | Beneficiary type | `BENEFICIARY_TYPES` | Franchisee, MF, Super MF, Team Leader, Other | zod + mongoose enum | C | TIER_OF |
| 71 | :372 | Business vertical | `VERTICALS` | Franchise Model, Business Model | **dropped by zod** | C | bug |
| 72 | :410 | Bank name | Company settings banks (fallback 8) | — | free | A | |
| 73 | :422 | Account type | inline | Current, Savings | **zod enum** | B | → `bankAccountTypes` |
| 74 | :431 | Document type | `DOC_TYPES` | Cancelled Cheque, Bank Statement | not sent | B | `financeDocTypes` |
| 75 | BmCategories.tsx:231 | Business model (datalist) | inline | Owned & Operated, Partner Operated | free | B | → `bmBusinessModels` |
| 76 | :237 | Applicable payout | Yes/No | — | boolean | C | |
| 77 | :238 | Partner share rule | `SHARE_RULES` :19 | None, As per agreement, Fixed amount per month, Percentage of gross payout, Percentage of post-rent payout, Percentage of post-expense profit | free | B\* | 'None' is checked (SiteDetail.tsx:70) → `bmShareRules` |
| 78 | :240 | Status | inline | Active, Inactive | zod enum | C | |
| 79 | :246 | Expense heads (chips) | `EXPENSE_HEADS` | 6 | zod enum | C | `MANDATORY_HEADS`, Rent |
| 80 | BmPayoutForm.tsx:116 | Financial year | `FY_OPTIONS` const | 2025-26 … 2027-28 | not sent | B→A | use Company settings `fyOptions` |
| 81 | BmSiteForm.tsx:241 | Business model | 2 + categories | — | not sent | B | `bmBusinessModels` |
| 82 | :242 | Site status | inline | Active, Inactive | zod enum | C | |
| 83 | :245 | Map to (radio) | inline | MF, SMF, Franchisee | — | C | |
| 84 | PlanMapping.tsx:140 | Vertical | `VERTICALS` | 2 | zod enum | C | |
| 85 | :170 | Applicable beneficiary | `BENEFICIARY_KINDS` | MF, Super MF, Franchisee | zod enum | C | plans/service.ts:359 |
| 86 | planWizardParts.tsx:278 | Model type | `MODEL_TYPES` | ATM, CRM | **zod enum plans/routes.ts:27** | B\* | overlaps `machineTypes` ('CRM' locked) |
| 87 | :283 | Plan type | `PLAN_TYPES` | Upfront Fee Model, Revenue Share Model, Fixed Rental Model | **zod enum** | B | → `payoutPlanTypes` |
| 88 | :291 | Vertical | `VERTICALS` | — | zod enum | C | |
| 89 | :310 | Applicable for | `APPLICABLE_FOR` | Franchisee, MF, Both | zod enum | C | |
| 90 | :339 | GST rate | `GST_RATES` | 5 rates | literals | C | |
| 91 | :425 | Plan category | `PLAN_CATEGORIES` | Flat rate per TXN, Slab Wise Per TXN | zod enum | C | maths |
| 92 | :484 | Incentive type | `INCENTIVE_TYPES` | One-Time, Per Transaction, Threshold-Based | zod enum | C | |
| 93 | :486 | Incentive applicable to | `INCENTIVE_TO` | MF, Franchisee, Team Leader | zod enum | C | |
| 94 | :487 | Calculation basis | `INCENTIVE_BASIS` | Per Site, Per Transaction, Successful Cash TXN, Successful Non Cash TXN, Total TXN | free `max(60)` | B | → `incentiveBases` |
| 95 | :488 | Transaction type | `TXN_TYPES` | Cash, Non Cash, Both | **zod enum** | B | → `incentiveTxnTypes` (or keep fixed) |
| 96 | :491 | Payment frequency | `FREQUENCIES` | One-Time, Monthly, Quarterly | zod enum | C | |
| 97 | :496 / :501 / :536 / :553 | Rental kind / rental to / GST applicable / guarantee type | consts | — | zod enum | C | 4 fields; plans/service.ts:74-81 |
| 98 | payouts/Registers.tsx:294 | TDS / GST % | finance rules `tdsRates` | 0, 1, 2, 5, 10, 18 | browser only | A | |
| 99 | Release.tsx:450 | Pay from | company bank accounts | — | free | A | |
| 100 | Release.tsx:467 | Payment mode | inline | NEFT, RTGS, IMPS | zod enum | C | bank file |
| 101 | Rules.tsx:20-30 | 6 policy decisions + rentAlreadyDeducted | inline | — | zod enum | C | **negativeProfitTreatment is free text in the FE but a zod enum in the BE** |
| 102 | RunRecord.tsx:570 | Entry type | inline | Adjustment, Reversal | zod enum | C | |
| 103 | TeamLeader.tsx:465 | Profit sharing type | inline | Percentage, Fixed | zod enum | C | |
| 104 | TlCalculation.tsx:407 | Payment status | inline | Pending, Paid, Hold | zod enum | C | |

Record lookups (R): `BmPayoutForm.tsx:118`, `BmSiteForm.tsx:213/228/266-272`, `PlanMapping.tsx:144/148/305/455-463`, `planWizardParts.tsx:304`, `RunRecord.tsx:561`, `TeamLeader.tsx:417` (fake `TEAM_LEADERS`), `:428`, `Accounts.tsx:425`, `FinanceControls.tsx:297`, `AccountRecord.tsx:377-397`.

---

## 7. Legal

| # | file:line | Form | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 1 | legal/DocDialogs.tsx:297 | Upload signed copy | Document type | `UPLOAD_CHOICES` | LOI, AFF, AGR, MFA, SMFA, PVC, CHQ, NOT | zod enum `DOC_KINDS` | C | routing and sequence |
| 2 | :307 | Upload PVC | PVC type | `PVC_TYPES` | FR, MF, SMF, Employee, Vendor | zod enum | C | pvcService.ts:287 |
| 3 | :318 | Upload PVC | Person | register | — | — | R | |
| 4 | :328 (+ 4 forms) | Several | Site ID | Site Master | — | — | R | |
| 5 | :336 | Upload agreement | Link status | `LINK_STATUS` :14 | 6 (Link Pending at WLAO End … Completed Done) | free `max(40)` (note only) | B | → `legalLinkStatuses` |
| 6 | :365 | Upload notice | Notice type | `NOTICE_TYPES` :29 | Legal Notice, Demand Notice, Show Cause Notice, Termination Notice, Other | **zod + mongoose enum legal/model.ts:265** | B | → `noticeTypes` |
| 7 | :462 | Share original | Document | `DOC_KINDS` | 8 | zod enum | C | `DOC_SEQUENCE` |
| 8 | :558 | Share revision | Reason | `REVISION_REASONS` :483 | 5 | free | B | → `legalRevisionReasons` |
| 9 | :717 | Courier dispatch | Direction | `COURIER_DIRECTIONS` | To Franchise, From Franchise, To Bank | **zod + mongoose enum** | B | → `legalCourierDirections` (or keep fixed) |
| 10 | :799 | Courier status | Status | `COURIER_STATUSES` | Dispatched, In Transit, Delivered, Returned | zod enum | C | service.ts:314 |
| 11 | ChequeForm.tsx:165 | Cheque | Type | `CHEQUE_NEW_TYPES` | FR, SMF, MF, Employee, Vendor (+ Party Vendor) | **zod enum** | B | → `chequePartyTypes` |
| 12 | :229 | Cheque | Dispatched to | `CHEQUE_DISPATCH_TO` | Hitachi, BOI, BOB | **zod + mongoose enum** | B | → `chequeDispatchTo` |
| 13 | :237 | Cheque | Acknowledgement | `CHEQUE_ACK` | Acknowledged, Pending, Received, Rejected | zod enum | C | |
| 14 | :281 | Cheque rows | Allotted to | `ALLOTTED` | Hitachi, Dexter, Bank, Both | zod enum | C | service.ts:505 |
| 15 | :301 | Cheque | Documents type | inline | Cheque Scan PDF, Email Acknowledgment | **zod enum** | B | → `chequeDocTypes` |
| 16 | :307 | Cheque | Handover staff | employees | — | — | R | |
| 17 | OtherForm.tsx:162 | Other document | Category | `OTHER_NEW_CATEGORIES` (of 11) | NOC Clearance, Indemnity Bond, Rent Agreement, Property Deed, Other | **zod enum `OTHER_CATEGORIES`** | B\* | 'Legal Notice' reserved (OtherRecord.tsx:27, NoticeList.tsx:27) → `legalOtherCategories` |
| 18 | OtherForm.tsx:185 / OtherRecord.tsx:270 | Other document | Verification status | `OTHER_STATUSES` | 5 | zod enum | C | auto-expire, rights |
| 19 | PvcForm.tsx:140 | PVC | Type | `PERSON_TYPES` | 5 | zod enum | C | |
| 20 | :167 | PVC | Status | `PVC_STATUSES` | Active, Pending, Not Generated, Signature Pending | zod enum | C | `PVC_LOCKED` |
| 21 | PvcPersons.tsx:254 | New person | Person type | `PERSON_TYPES` | 5 | zod enum | C | |
| 22 | :264 | New person | Employee | employees | — | — | R | |
| 23 | PvcPersonRecord.tsx:399 | Modification | Reason code | `MODIFICATION_REASONS` | 8 codes (WRONG_DOCUMENT …, OTHER) | **zod enum pvcModel.ts:24** | B\* | 'OTHER' reserved → `pvcModificationReasons` |
| 24 | :411 | Override | Type | inline | Override, Waiver | zod enum | C | |
| 25 | PvcPolicy.tsx:150 | Policy | Block level | `LEVELS` | None, Warning, Restricted, Hard block | zod enum | C | |
| 26 | :120 | Policy | Person types | `PERSON_TYPES` | — | zod enum | C | |
| 27 | :129 | Policy | Reminders | `REMINDERS` | keys | — | C | |
| 28 | :159 | Policy | Restricted operations | `PVC_OPERATIONS` | 5 keys | zod enum | C | |
| 29 | :173-182 | Policy | Verifier / approver / override roles | `STAFF_ROLES` | — | zod enum | C | |

Free-text fields that should become pickers: legal courier company (`DocDialogs.tsx:725`) → dak `courier`; cheque FR bank (`ChequeForm.tsx:272`) → `banks`.

---

## 8. HR (employee onboarding, HRMS, tasks)

| # | file:line | Form | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 1 | franchise/EmployeeForm.tsx:370 | Onboard | Onboard as | `JOB_TYPES` | Permanent, Contractual | zod + mongoose enum | C | |
| 2 | :396 | Onboard | Send notification? | Yes/No | — | profile | C | |
| 3 | :410 | Onboard | Employee status | `STATUSES` | Pending, Active, Probation, Inactive | `EMP_STATUSES` | C | creates the employee |
| 4 | :445 | Personal | Gender | `GENDERS` | Male, Female, Other | free | B | → `genders` |
| 5 | :459 | Personal | Marital status | `MARITAL` | Unmarried, Married, Divorced, Widowed | free | B | → `maritalStatuses` (franchise uses "Single") |
| 6 | :464 | Personal | Nationality | `NATIONALITIES` | Indian, Other | free | B | → `nationalities` |
| 7 | :469 | Personal | Blood group | `BLOOD_GROUPS` | A+ … AB- (8) | free | B | → `bloodGroups` (fixed in practice) |
| 8 | :522 | Address | State | local `STATES` (8) | — | free | B→A | `states` |
| 9 | :547 | Employment | Designation | `DESIGNATIONS` @/data/employees.ts:127 | Support Executive, Senior Support Executive, Field Engineer, ATM Maintenance Engineer, Operations Lead, Area Manager, Network Specialist, Finance Executive, HR Onboarding Specialist | `max(80)` | B | → `designations` |
| 10 | :552 | Employment | Department | `DEPARTMENTS` employees.ts:117 | WLA, Operations, Field Service, IT & Networks, Finance, HR, Legal & Governance | `max(80)` | B | → `departments` (one list shared with broadcast/mail/tasks/push) |
| 11 | :557 | Employment | Functional role | `FUNCTIONAL_ROLES` :66 | L1 Support, L2 Support, Field Support, Field Operations, Branch Head | free | B | → `functionalRoles` |
| 12 | :562 | Employment | Organization unit | `ORG_UNITS` employees.ts:139 | 8 | free | B→R | setupcfg OrgUnit |
| 13 | :567 | Employment | Project | `PROJECTS` :150 | 5 | `max(100)` | B | → `employeeProjects` |
| 14 | :572 | Employment | Reporting manager | `REPORTING_MANAGERS` (5 hard-coded) | — | matched to an Employee | R | must be an employee lookup |
| 15 | :577 | Employment | Job type | `JOB_TYPES` | — | profile | C | |
| 16 | :580 | Employment | Vendor name | `VENDORS` :166 | Direct Payroll, CMS Info Systems, SIS Security Ltd, Writer Safeguard India, Brinks Arya Pvt Ltd | free | B→A | `vendors` ('Direct Payroll' reserved) |
| 17 | :588 | Employment | Salary booked under project | `PROJECTS` | — | free | B | `employeeProjects` |
| 18 | :605 | Employment | Geo-fencing name | `GEO_FENCING_ZONES` :185 | 6 | free | B | → `geoFences` |
| 19 | :625 | Employment | Skills (chips) | `ALL_SKILLS` :194 | 9 | free | B | → `skills` |
| 20 | employeeForm/parts.tsx:179 | Education | Course type | `COURSE_TYPES` | Full Time, Part Time, Distance, Diploma | free | B | → `courseTypes` |
| 21 | :744 | Bank | Bank name | `BANKS` employees.ts:174 (8) | — | free | B→A | `banks` |
| 22 | :771 | Bank | Account type | `ACCOUNT_TYPES` | Savings, Current, Salary | free | B | `bankAccountTypes` |
| 23 | :776 | Bank | Cheque facility | inline | Available, Not Available | free | B | `chequeFacility` |
| 24 | :787 | Bank | Salary payout mode | `PAYOUT_MODES` | Bank Transfer (NEFT/RTGS), Cheque, Direct Payroll UPI | free | B | `paymentModes` |
| 25 | people/hrms/Attendance.tsx:293 | Attendance | Status | `STATUSES` | Present, Late, On Leave, Half Day | zod + mongoose enum | C | leave.ts:196 |
| 26 | Leave.tsx:421 | Apply leave | Leave type | `LEAVE_TYPES` | Casual Leave, Sick Leave, Earned Leave, Leave Without Pay | zod + mongoose enum | C | `LEAVE_ENTITLEMENT` keyed by type. Could be B if entitlement days moved onto the master row. |
| 27 | :507 | Regularise | Requested status | inline | Present, Half Day | zod enum | C | |
| 28 | ExpenseForm.tsx:205 | Claim | Claim type (segmented) | `SEGMENTS` | Office, Field, Other | mongoose enum | C | |
| 29 | :332 | Claim line | Travel mode | `TRAVEL_MODES` | Petrol / Fuel, Local Travel, Intercity Travel, Accommodation, Daily Allowance (DA) | free `max(40)` | B | → `travelModes` |
| 30 | :340 | Claim line | Expense head | HRMS expense master | 24 | enforced active | A | |
| 31 | :353 | Claim line | Payment mode | `PAYMENT_MODES` | UPI, Cash, Card, Net Banking | **zod + mongoose enum** | B | `paymentModes` |
| 32 | ExpenseMaster.tsx:199 | Expense head | Category | `HEAD_CATEGORIES` | Travel & field, Office administration, Staff welfare, Other | **zod + mongoose enum** | B | → `expenseHeadCategories` |
| 33 | :206 | Expense head | Applies to | `APPLICABLE_TO` | 4 | zod enum | C | segment mapping |
| 34 | people/tasks/TaskCreate.tsx:171 | Create task | Priority | `PRIORITIES` | Critical, High, Medium, Low | zod enum | C | risk score |
| 35 | :178 | Create task | Department | `DEPTS` taskTypes.ts:53 | Sales, Franchise, Verification, Finance, Legal, Operations, Projects, Support | **zod + mongoose enum tasks/model.ts:53** | B | `departments` (service.ts:367 builds the grid from the list) |
| 36 | :185 | Create task | Kind | `KINDS` | Ad-hoc, Daily Routine, Monthly | zod enum | C | approval for Ad-hoc |
| 37 | :209 | Create task | Due in (chips) | `PRESETS` | 4–168 h | — | B | UI convenience |
| 38 | QuickCreateDialog.tsx:95 | Quick task | Priority | as #34 | — | zod enum | C | |
| 39 | :102 | Quick task | Kind | as #36 | — | zod enum | C | |
| 40 | :109 | Quick task | Department | as #35 | — | zod enum | B | |
| 41-43 | TaskCreate.tsx:198-236, QuickCreateDialog.tsx:80, TaskList.tsx:491, RebalanceDialog, TaskRecord | Tasks | Assignee / reviewer / approver / parent / reassign / mention | employees / tasks | — | — | R | grouped |

---

## 9. Identity (access control)

All of these are **C**: they are the permission engine's own vocabulary, or **R** (roles and users). None should become an admin-editable master. Roles are already admin-managed records.

| # | file:line | Field | Source | BE | Class |
|---|---|---|---|---|---|
| 1 | admin/AccessControl.tsx:288 | Reports to (role) | roles | string | R |
| 2 | :301 | Data scope | `ACCESS_DATA_SCOPES` (Company, Department, Region, Team, Own Franchise) | zod + mongoose enum | C |
| 3 | :309 | Panels | `PANELS` (web, franchiseApp, fieldApp) | zod enum | C |
| 4 | :319 | Copy permissions from | roles | — | R |
| 5 | :414 / :433 | Role / copy from | roles | — | R |
| 6 | :505 | Permission matrix | `ACCESS_ACTIONS` (25) | zod enum | C |
| 7 | :650 | Additional roles | roles | — | R |
| 8 | :683 | Override module | catalog | string | C |
| 9 | :691 | Override action | `ACCESS_ACTIONS` | zod enum | C |
| 10 | :697 | Override effect | Grant, Revoke | zod enum | C |
| 11 | :972 | New Super Admin | users | — | R |
| 12 | :997 | Engine mode | legacy, shadow, new | zod enum | C |
| 13 | :1026 | SA conflict role | `ROLES` | zod enum | C |
| 14 | access/ChainsTab.tsx:179/196 | Acting / notify roles | roles | — | R |
| 15 | :289 / :297 | Alt module / action | catalog | zod enum | C |
| 16 | :200 | Notify levels | L1–L5 | — | C |
| 17 | admin/Roles.tsx:242 | Data scope (legacy) | `DATA_SCOPES` (6) | zod enum | C |
| 18 | :207 / :384 | Rights matrix | `ACTIONS` (13) | zod enum | C |
| 19 | :348 | Module | `APP_MODULES` (12) | zod enum | C |
| 20 | admin/opsPermissions.tsx:153 | Employee | staff | — | R |
| 21 | :163 | Module | `OPS_MODULES` | zod enum | C |
| 22 | :170 | Effect | Grant, Revoke | zod enum | C |
| 23 | :177 | Actions | `OPS_ACTIONS` | zod enum | C |
| 24 | :400 / :448 | Ops roles matrix | `OPS_ROLES` | zod enum | C |
| 25 | admin/SecurityPolicy.tsx:393 | Second system login | Block, Approved Session Transfer, Replace Previous | zod enum | C |
| 26 | :428 | Backup frequency | Hourly, Every 6 hours, Daily, Weekly | zod enum | C |

---

## 10. System (setup config, workflow templates, support, reports)

| # | file:line | Form | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 1 | setup/config/ComplaintTypes.tsx:256 | Complaint type | Category | existing categories | — | string | A | |
| 2 | :264 | Complaint type | FLM required | Yes/No | — | boolean | C | |
| 3 | :270 | Complaint type | Active | Yes/No | — | boolean | C | |
| 4 | :276 | Complaint type | Priority | `CT_PRIORITIES` | 4 | zod enum | C | SLA |
| 5 | :281 | Complaint type | Department | `CT_DEPARTMENTS` | 5 | zod enum | C | escalation matrix |
| 6 | :286 | Complaint type | Engineer type | `ENGINEER_TYPES` typeMaster.ts:16 | ATM, Network, UPS | **zod enum setupcfg/routes.ts:228** | B→A | `engineerTypes` |
| 7 | SlaRules.tsx:352 | SLA rule | Category | `SLA_CATEGORIES` setupcfg/model.ts:7 | Operations & CBR, ATM Maintenance (FLM/SLM), Reconciliation & Disputes, KYC & Onboarding, Settlement & Payout, Complaint Resolution | **zod + mongoose enum** | B\* | 'Complaint Resolution' reserved (complaints/sla.ts:3) → `slaCategories` |
| 8 | :357 | SLA rule | Severity | inline | Critical, High, Medium, Low | zod enum | C | = complaint priority |
| 9 | :378 | SLA rule | Workflow module | `WF_MODULES` (21) | — | zod enum | C | |
| 10 | EscalationHierarchy.tsx:366 | Contact | Level | 1–5 | — | number | C | |
| 11 | :371 | Contact | Incident category | local `CATEGORIES` :37 (= `ESC_CATEGORIES`) | 5 | free `max(80)` | B | → `escalationCategories` |
| 12 | :394 | Contact | Status | Active, Under Review | — | zod enum | C | |
| 13 | :400 | Contact | Workflow modules | `WF_MODULES` | — | zod enum | C | |
| 14 | :114 | Contact | Channels (no control; fixed Email+SMS) | `ESC_CHANNELS` | 9 | zod enum | B | add a picker → `escalationChannels` |
| 15 | OrgUnitList.tsx:281 | Org unit | Unit type | `ORG_TYPES` | Corporate Headquarters, Zonal Office, Regional Division, Functional Department | **zod + mongoose enum** | B | → `orgUnitTypes` |
| 16 | :286 | Org unit | Parent unit | org units | — | string | R | |
| 17 | :310 | Org unit | Status | Active, Inactive | — | zod enum | C | |
| 18 | setup/workflow/Checklists.tsx:188 | Checklist row | Photo rule | Multiple, Optional, None | — | zod enum | C | |
| 19 | :194/:195 | Checklist row | Mandatory / Active | boolean | — | — | C | |
| 20 | EmailTemplateForm.tsx:300 | Template | Module | `WF_MODULES` | — | zod enum | C | |
| 21 | :306 | Template | Trigger event | `WF_EVENTS` | — | zod enum | C | |
| 22 | :341 | Template | To | `TEMPLATE_TO` | 6 | zod enum | C | |
| 23 | :347 | Template | Escalation level | L0–L5 | — | number | C | |
| 24 | :351/:352 | Template | CC / BCC role chips | `COPY_OPTIONS` | 9 | **dropped in API mode** | C | bug |
| 25 | :354 | Template | Timing | `TEMPLATE_TIMING` | 5 | zod enum | C | |
| 26 | :362 | Template | Status | Active, Inactive | — | zod enum | C | |
| 27 | Hierarchy.tsx:174 / :275 / :370 | Reporting line / replacement / module owner | employees | — | — | R | 3 fields, counted as 2 |
| 28 | Hierarchy.tsx:499 | Resolver tool | Module | `WF_MODULES` | — | — | C | |
| 29 | account/TicketsPage.tsx:354 | New ticket | Ticket type | `CATEGORIES` ticketsShared.tsx:13 (hard-coded, although `/support/meta` serves it) | Operations & CBR, Account Mapping, Settlement & Payout, ATM Terminal Error, KYC & Verification, General Support | **zod + mongoose enum support/model.ts:9** | B | → `ticketCategories` |
| 30 | :363 | New ticket | Priority | `PRIORITIES` | High (4h), Medium (24h), Low (48h) | zod enum | C | `PRIORITY_SLA_HOURS` |
| 31 | TicketRecord.tsx:130 | Ticket | Status | `STATUSES` | 5 | zod enum | C | |
| 32 | :365 | Ticket | Assign to | agents | — | — | R | |
| 33 | admin/Reports.tsx:584/598/608 | Schedule report | Report / frequency / format | catalogue / inline | — | zod enum | C | 3 fields |
| 34 | admin/Backup.tsx:133 | Run backup | Scope | `SCOPES` | Full database, Security logs, Documents | local | C | |
| 35 | sites/hub/MasterOverview.tsx:655 | Send reminder | Send to | users | — | — | R | |

---

## 11. Privacy

| # | file:line | Field | Source | Values | BE | Class | Logic |
|---|---|---|---|---|---|---|---|
| 1 | admin/PrivacyLists.tsx:385 | Rights request: new status | `NEXT` state machine | Submitted → … Completed / Rejected | zod enum `RIGHTS_STATUSES` | C | privacy/service.ts:355 |
| 2 | :496 | New rights request: right | `RIGHT_TYPES` @/data/privacy.ts:118 | Access, Correction, Erasure, Grievance redressal, Withdraw consent, Nominate | zod enum | C | service.ts:334, :355 (DPDP Act rights) |

Privacy filters (grievance categories, breach sources) are listed in §13. `GRIEVANCE_CATEGORIES` and `BREACH_SOURCES` would be B if a create form exposes them later.

---

## 12. Mobile app

### 12.1 Live v2 app (`rbac-fe/v2/src/mobile`)

| # | file:line | Screen | Field | Source | Values | BE | Class | Logic / notes |
|---|---|---|---|---|---|---|---|---|
| 1 | screens/eod/NewEod.tsx:107 | New EOD | Purpose | `EOD_PURPOSES` + "Random EOD" | 16 + 1 | zod enum | C | `purposeType` |
| 2 | :116 | New EOD | CRM ATM | sites | — | — | R | |
| 3 | :143 | New EOD | EOD category | `EOD_CATEGORIES` | 6 | **zod enum** | B | shared with web → `eodCategories` |
| 4 | :153 | New EOD | Audit reason | `AUDIT_REASONS` | 7 | **zod enum** | B\* | 'Random audit', `Other…` |
| 5 | screens/ops/parts.tsx:67 | Ack box | Language | inline | English, Hindi | zod enum | C | |
| 6 | screens/cbr/Entry.tsx:74 | CBR | ATM ID | sites | — | — | R | |
| 7 | :96 | CBR | Form (segment) | inline | axis, wla | in remarks | C | |
| 8 | screens/complaints/RaiseSteps.tsx:22 | Raise | ATM | sites | — | — | R | |
| 9 | :55-90 | Raise | Category / type | Complaint Type master | — | `assertComplaintType` | **A** | |
| 10 | :155 | Raise | FLM | inline | Done, Not Done | zod enum | C | |
| 11 | :167 | Raise | FLM fixed? | inline | no, yes | route choice | C | |
| 12 | screens/chargeback/EvidenceForm.tsx:131 | CB evidence | Nature of incident | `NATURES_OF_INCIDENT` | 3 | free | B\* | `cbNatureOfIncident` |
| 13 | :143 | CB evidence | Txn confirmation | `TXN_CONFIRMATIONS` | 4 | **zod enum** | B | `cbTxnConfirmations` |
| 14 | :155 | CB evidence | Evidence kind | `EVIDENCE_KINDS` | 4 | zod enum | C | |
| 15 | screens/failedTxns/RaiseSteps.tsx:23 | FTD | ATM | sites | — | — | R | |
| 16 | :39 | FTD | TXN type | `FTD_TXN_TYPES` | 5 | **zod enum** | B | `ftdTxnTypes` |
| 17 | screens/Alf.tsx:85 | ALF | ATM | sites | — | — | R | |
| 18 | :97 | ALF | Purpose | `PURPOSES` (copy of `ALF_PURPOSES`) | 6 | **zod enum** | B | **duplicate** → `alfPurposes` |
| 19 | :166 | Indent | ATM | sites | — | — | R | |
| 20 | screens/SfForecast.tsx:174 | Forecast | ATM | sites | — | — | R | |
| 21 | :187 | Forecast | CRA feasibility | `CRA` :19 | CMS, SIS, Writer, Brinks, Other | **zod enum** | B→A | `craAgencies` |
| 22 | screens/RpRolls.tsx:140 | RP rolls | ATM | sites | — | — | R | |
| 23 | screens/uploads/NewUpload.tsx:118 | Upload | Category (cards) | `CATEGORIES` :12 | Monthly Site Photographs, Additional Documents, Operations Documents, ATM Readiness, Other Uploads | free `max(60)` | B | → `franchiseUploadCategories` (icon/hint need defaults) |
| 24 | :139 | Upload | Site | sites | — | — | R | |
| 25 | screens/legal/KycView.tsx:92 | Add KYC doc | Document type | `KYC_DOC_TYPES` :12 | 13 (Aadhaar Card (Front & Back), PAN Card, …, Other Document) | free `max(60)` | B\* | 'Other Document' reserved → `kycDocTypes` |
| 26 | screens/legal/NewCheque.tsx:101 | Add cheque | Site | sites | — | — | R | |
| 27 | :113 | Add cheque | Bank (searchable) | `BANKS` mobile/banks.ts (86) | — | free | B→A | `banks` |
| 28 | :119 | Add cheque | Allotted to | inline | Dexter, Hitachi, Bank, Both | zod enum | C | |
| 29 | :140 | Add cheque | Sent by (courier) | `COURIERS` :16 | India Post (Speed Post), BlueDart, DTDC, Trackon, Professional Couriers, Delhivery, By hand | free | B→A | dak `courier` (spellings differ) |
| 30 | screens/accounts/ClfForm.tsx:104 | CLF | ATM | sites | — | — | R | |
| 31 | :143 | CLF | Payment type | inline | NEFT, RTGS, IMPS, UPI | **zod enum** | B | `paymentModes` |
| 32 | :154 | CLF | CLF count | inline | 1st–4th | zod enum | C | |
| 33 | screens/accounts/GstNew.tsx:61 | GST | ATM | sites | — | — | R | |
| 34 | :85 | GST | GST rate | inline | 0, 5, 12, 18, 28 | literals | C | |
| 35 | screens/accounts/SdForm.tsx:78 | SD | ATM | sites | — | — | R | |
| 36 | :103 | SD | Bank | `BANKS` (86) | — | free | B→A | |
| 37 | screens/accounts/BankRequestForm.tsx:103 | Bank change | Bank | `BANKS` (86) | — | free | B→A | |
| 38 | screens/accounts/Wla.tsx:113 | WLA upload | ATM | sites | — | — | R | |
| 39 | :128 | WLA upload | PDF password protected? | inline | no, yes | boolean | C | |
| 40 | screens/sites/StageView.tsx:105 | Checklist | Item status | `/installations/checklists` | per item | config | **A** | |
| 41 | :136 | Activation | Tech / cash live | inline | Pending, Live | zod enum | C | |
| 42 | screens/Login.tsx:198 | Login | Password / OTP | inline | — | auth | C | |
| 43 | screens/login/HelpSheets.tsx:47 | Forgot password | Send by | inline | sms, email | auth | C | |

`mobile/banks.ts` is a hand-written list of 86 banks. It is **not** wired to `/categories/banks`, and it duplicates and extends `DEFAULT_BANKS` (44) in `@/data/onboardingMasters.ts:9`. Seed the `banks` category from this file (insert-only), then delete it.

### 12.2 Legacy `modules/franchiseApp`

This is a mock shell, except for its Sites screen. About 30 selects with hard-coded options and `alert()` submits:
- `MobileAccountsScreen.tsx:888/912/1000/1035/1475/1623/1666`
- `MobileChargebackScreen.tsx:221/309`
- `MobileComplaintsScreen.tsx:381` (stale `COMPLAINT_TYPES`)
- `MobileEodScreen.tsx:269/283/325`
- `MobileFailedTxnScreen.tsx:164/176/359`
- `MobileLegalScreen.tsx:775/1448`
- `MobileUploadsScreen.tsx:141`
- `MobileSitesScreen.tsx:95/570` (live)

**Recommendation: retire the shell** (`legacy/classicRoutes.tsx:141`) instead of migrating it.

---

## 13. List-page filters

These are not counted in §1. Each filter should read the same master as its input field. Full per-file lists, in short form:

- **Communication:**
  - BroadcastList.tsx:225-257
  - BroadcastReports.tsx:131-138
  - Mailbox.tsx:296-339
  - PushNotifications.tsx:179-186
  - daak InwardTab.tsx:508-529. The courier filter at :523 uses static `COURIER_OPTIONS`; switch it to the master.
  - daak OutwardTab.tsx:618-633
- **Franchise:**
  - Applications.tsx:151/160
  - ApplicationDocs.tsx:92
  - ApnaApp.tsx:229-233
  - Employees.tsx:104-133 (`DEPARTMENTS`, `ORG_UNITS`, `DESIGNATIONS`)
  - ExitList.tsx:121-138
  - FranchiseList.tsx:254-287 (`STATES`, `NETWORK_STATUSES`)
  - Hierarchy.tsx:247
  - Kyc.tsx:139/148
  - NetworkApprovals.tsx:204
  - NetworkDashboard.tsx:233-269
  - NetworkOnboarding.tsx:138-151
  - TransferHistory.tsx:154-170
  - TransferList.tsx:127-144
  - SiteClosure.tsx:140
- **Projects:**
  - hub/AccountMapping.tsx:139-141,302
  - AuditLog.tsx:62-63
  - Categories.tsx:222
  - EngineerMapping.tsx:210-296 (hard-coded ATM/UPS/Network; switch to `engineerTypes`)
  - LegalTracking.tsx:130-134
  - ManagerMapping.tsx:97-262
  - MasterOverview.tsx:243-610
  - StaffMapping.tsx:173-468
  - TisRegister.tsx:79-81
  - InstallationList.tsx:156,264
  - Lifecycle.tsx:68-70
  - ProjectsInsights.tsx:102,136
  - ProjectsList.tsx:178-401
  - SitesList.tsx:266,370
  - TabActivity.tsx:100,106
  - TabReport.tsx:139
- **Operations:**
  - AlfForecastSheet.tsx:148-160
  - AlfRegister.tsx:162-174
  - business/AlfForecast.tsx:160-186,623
  - BmCashForecast.tsx:276-289
  - SiteExpenses.tsx:149
  - CallingModule.tsx:184-243
  - CashOverview.tsx:173-185,334-340
  - CashRegister.tsx:291-307
  - cbr/*
  - DmsDatabase.tsx:218-547
  - EodList.tsx:143-192
  - EodOverview.tsx:104-122
  - EodHistory.tsx:114-151
  - MonthlyEod.tsx:182-271
  - HampReport.tsx:184
  - intel/Mis.tsx:140-401
  - ServerMisReport.tsx:69
  - NonTxnPenalty.tsx:160-675
  - RpRollsList.tsx:203-502
  - TdsList.tsx:111-157
  - TdsReport.tsx:68-93
  - TxnList.tsx:128-271
  - TxnWeekly.tsx:93
  - WlaList.tsx:114-129
  - WlaReport.tsx:63-77
  - WlaIndent.tsx:158-167
  - ComplaintsPage.tsx:368-451
  - Overview.tsx:124-126
  - OperationsDashboard.tsx:218-236
  - AssetsDashboard.tsx:388-518
  - DisputesPage.tsx:280-464
  - FranchiseUploadsPage.tsx:163-172
  - WorkflowTasks.tsx:217-221
  - reports/CbrDatabase.tsx:190-208
  - Dlr.tsx:151-157
  - SheetPages.tsx:94,149
  - MonthlyCbrMis.tsx:389-793
  - MonthlyTxns.tsx:162-413
- **Finance:**
  - registers.tsx filter definitions (rendered at RegisterList.tsx:337): sd 311-318, clf 447-454, gst-invoices 589-592, gst-mappings 741-743, settlement 876-879, ac-change 998, openings 1105-1108, settlement-banks 1179-1181, payout-accounts 1227, tds 1301-1305, salaries 1366-1370, staff-expenses 1469-1472, overage 1553-1554, icici-sr 1637
  - RegisterList.tsx:415
  - FinanceOverview.tsx:158,216
  - GstEngine.tsx:288-550
  - GstInvoiceReport.tsx:121-135
  - payouts: Accounts, Analytics, BmCategories, BmPayouts, BmPnl, Business, Overview, PayoutData, PlanMapping, Plans, PlanWizard, Registers, Reports, Runs, table, TeamLeader, TlCalculation
- **Legal:**
  - ChequeList.tsx:107-128
  - LegalDocuments.tsx:309-320
  - NoticeList.tsx:55-70 (its own copy of `NOTICE_TYPES`)
  - OtherList.tsx:104-125
  - PvcList.tsx:114-300
  - PvcOverrides.tsx:42
  - PvcPersons.tsx:83-108
  - PvcReminders.tsx:59-73
  - shared.tsx:711-727
  - SiteRegister.tsx:227-266
- **HR:**
  - Attendance.tsx:152-162
  - ExpenseMaster.tsx:55
  - Expenses.tsx:161-382
  - Leave.tsx:244-253
  - CommandCenter.tsx:136-151
  - TaskList.tsx:237-288
- **Identity / System / Privacy:**
  - AccessControl.tsx:123-422
  - Roles.tsx:138-156
  - opsPermissions.tsx:371-489
  - Users.tsx / SecurityLogs.tsx / Backup.tsx (ClientList filters)
  - PrivacyLists.tsx:114-304 (`GRIEVANCE_CATEGORIES`, `BREACH_SOURCES`)
  - ComplaintTypes.tsx:194-203
  - EscalationHierarchy.tsx:255-259
  - OrgUnitList.tsx:204-208
  - SlaRules.tsx:261-269
  - Checklists.tsx:53,144
  - AddressMaster.tsx:111-113
  - Notifications.tsx:113-115
  - EmailLog.tsx:72-74
  - EmailTemplates.tsx:101-103
  - WorkflowAudit.tsx:62-64
  - TicketsPage.tsx:131-171
  - HelpPage.tsx:49
- **Mobile:**
  - Alerts.tsx:68
  - Alf.tsx:37
  - Broadcasts.tsx:88 (`CATS`)
  - CashBalance.tsx:26,65
  - cbr/History.tsx:46
  - Chargeback.tsx:78,93
  - ComplaintList.tsx:42
  - DmsReport.tsx:42
  - GeneralDocs.tsx:46
  - Eod.tsx:60
  - IndentConfirmation.tsx:34
  - Payout.tsx:80
  - Privacy.tsx:38
  - Terms.tsx:62
  - SfForecast.tsx:75
  - Transactions.tsx:24-91
  - Uploads.tsx:63
  - Gst.tsx:40

---

## 14. Proposed master categories

Initial values for each master are today's values, from the FE const merged with the BE const and with duplicates removed. Values marked *(locked)* are reserved: they cannot be deactivated or renamed because code checks them.

### 14.1 Existing Category keys: wire the remaining fields to them

| Key | Fields to (re)wire | Used by (fields, incl. already-A) | Seed additions (insert-only) |
|---|---|---|---|
| `banks` | Finance `BANK_NAMES` ×14; daak cheque banks ×2; mobile `BANKS` ×3; EmployeeForm; networkReg; Company settings banks; payout AccountRecord | ≈ 26 (5 already A) | union of mobile/banks.ts (86), `DEFAULT_BANKS` (44), `BANK_NAMES`, `CHEQUE_BANKS`, Company settings banks, `employees.ts` BANKS |
| `states` | SiteCreate, TabDetails, recordDossier ×2, networkReg, NetworkOnboarding, FranchiseRecord, EmployeeForm, finance ×5, RP roll, broadcast audience, AddressMaster / dak address | ≈ 22 (5 already A) | 36 states/UTs; add a `gstStateCode` field (needed by CompanySettings `STATE_CODES`) |
| `districts` | SiteCreate, networkReg, NetworkOnboarding (these use `districtsOf`, which returns cities) | 6 (3 already A) | — |
| `cities` | recordDossier city | 2 | — |
| `craAgencies` | BmCashForecast, CashForm, SfForecast (mobile) | 4 (1 already A) | CMS Info Systems, SIS Prosegur, Writer Safeguard, Brinks India, FR (self-loading), Other. Map the short codes CMS / SIS / Writer / Brinks to these. |
| `machineTypes` | CashOverview, RP roll ×2, plan model type, installation `ATM_MAKES` | 7 (2 already A) | NCR, Perto, CRM *(locked)*, Hitachi, Diebold Nixdorf, Hyosung, Other. ATM vs CRM *class* stays C. |
| `engineerTypes` | TabPeople, ComplaintTypes engineer type, EngineerMapping filters | 3 (1 already A) | ATM, UPS, Network |
| `projectTypes` | wizard project type, dossier project type | 4 (2 already A) | + WLA Franchise Model |
| `plans` | dossier plan radio | 4 (3 already A) | + Sapphire, Topaz, Emerald (if still valid) |
| `vendors` | EmployeeForm vendor name | 3 (2 already A) | Direct Payroll *(locked)*, + agencies |
| `siteTypes` | (labels only) | 3 | codes FFM / SF / CRA / BM **locked**. Disable "Add" for this key. |
| `settlementTypes` | (labels only) | 2 | codes WLA / AXIS / ICICI **locked** |
| `tisCreatedBy` | — | 1 | code OTHER *(locked)* |
| dak `courier` | Inward courier + filter, RP logistics ×2, mobile NewCheque, legal courier free text | 7 (2 already A) | merge `COURIER_COMPANIES`, `COURIER_LIST`, `COURIERS`; Hand Delivery / By Hand *(locked)* |
| dak `documentType` | Inward document category (merge) | 2 | + `DOCUMENT_CATEGORIES` (10) |

### 14.2 New master keys (today's values become the seed)

| Proposed key | Used by (fields) | Initial values (today) | BE change needed |
|---|---|---|---|
| `departments` (employee) | EmployeeForm, broadcast audience, mail dept, TaskCreate, QuickCreate, push dept (6) | union of WLA, Operations, Field Service, IT & Networks, Finance, HR, Legal & Governance (employees.ts:117) + broadcast / mail / task / push lists. **Consolidate before seeding.** | remove the task `DEPTS` zod + mongoose enum |
| `designations` | EmployeeForm, push (2) | 9 + 6 | none |
| `functionalRoles` | 1 | L1 Support, L2 Support, Field Support, Field Operations, Branch Head | none |
| `employeeProjects` | 2 | 5 projects | none |
| `geoFences` | 1 | 6 zones | none |
| `skills` | 1 | 9 skills | none |
| `courseTypes` | 1 | Full Time, Part Time, Distance, Diploma | none |
| `qualifications` | 1 | 5 | none |
| `genders` | 2 | Male, Female, Other, Prefer not to disclose | none |
| `maritalStatuses` | 2 | Single/Unmarried, Married, Divorced, Widowed | none |
| `nationalities` | 1 | Indian, Other | none |
| `bloodGroups` | 1 | A+ … AB- | none (optional) |
| `bankAccountTypes` | 4 | Savings, Current, Salary, Other | remove 2 zod enums (payout account, beneficiary) |
| `chequeFacility` | 2 | Available, Not Available | none (or keep fixed) |
| `paymentModes` | 7 (applications, employee payout, BM expense, CLF ×2, HRMS claim, …) | NEFT / RTGS, NEFT, RTGS, IMPS, UPI, Cheque, Demand Draft, Net Banking, Card, Cash, Bank Transfer, Direct Payroll UPI, Axis Indent, ICICI SR, Other | remove the zod enums in clf, hrms and business. **Modes with logic** (SD, overage, FNF, release) stay C. |
| `circles` (child of state) | 2 | `LOCATIONS[*].circles` | none |
| `rbiCategories` | 3 | Metro, Urban, Semi Urban, Rural, NA | remove the projects `SITE_CATEGORIES` zod enum |
| `shopFormats` | 2 | Full Shop, Shop in Shop | none |
| `tisTypes` | 2 | Full TIS, SIS TIS, NO TIS | none |
| `atmLocationTypes` | 2 | Onsite, Offsite | remove the dossier.ts:11 zod enum |
| `meterTypes` | 2 | Permanent, Temporary | none |
| `premisesOwnership` | 3 | Owned / Own, Rented, Shared | none |
| `territoryTypes`, `territoryExclusivity` | 1 + 1 | 4 / 3 | none |
| `businessNatures` | 1 | 7 | none |
| `investmentRanges`, `incomeRanges` | 1 + 1 | 5 / 5 | none |
| `feePaymentPurposes` | 1 | 5 | none |
| `verificationStatuses` | 5 | union of the wizard B\* statuses | none |
| `crmTeams` | 1 | CRM North, CRM West, CRM South, CRM East | none |
| `dakBranches` | 2 | 6 hubs (flag `dispatch` on the first 4) | none |
| `dakDepartments` | 2 | 12 (BE list) | remove the outward zod enum (routes.ts:240) |
| `dakEnvelopeTypes` | 1 | 6 | none |
| `dakRacks` | 2 | 8 | none |
| `dakTags` | 2 | 12 | none |
| `callPurposes` | 1 | 22 | remove the zod + mongoose enum |
| `alfPurposes` | 2 | 6 (Other *(locked)*) | remove the zod enum |
| `alfRequestedTo` | 1 | HPY, Bank | remove the zod + mongoose enum |
| `eodCategories` | 2 | 6 | remove the zod enum |
| `eodAuditReasons` | 3 | 7 (Random audit, Other… *(locked)*) | remove the zod enum |
| `opsChecklistStatuses` | 4 | union of SF + HAMP (8); Hamp Updated *(locked)* | none (HAMP is free; SF is local only) |
| `hubLocations` | 1 | 10 | none |
| `wlaOperators` | 1 | HPY + used values | none |
| `atmComponents` | 2 | 10 | none (make `DEFAULT_COMPONENT` code-based) |
| `cbNatureOfIncident` | 3 | 6 (SF nature *(locked)*) | none |
| `cbErrorDescriptions` | 1 | 6 | none |
| `cbBankStatuses` | 1 | 4 | none |
| `cbOutcomes` | 1 | 4 | remove the zod enum |
| `cbTxnConfirmations` | 2 | 4 | remove the zod enum |
| `ftdTxnTypes` | 2 | 5 | remove the zod enum |
| `ftdResponseFrom` | 1 | Bank, NPCI, Recipient, Customer | remove the zod enum |
| `ftdOutcomes` | 1 | 5 | remove the zod enum |
| `franchiseUploadCategories` | 1 | 5 (+ icon / hint fields) | none |
| `kycDocTypes` | 1 | 13 (Other Document *(locked)*) | none |
| `financeDocTypes` | 8 | union of the RecordForm / payout doc lists | none |
| `depositCategories` | 1 | 4 | remove the zod enum |
| `settlementChannels` | 1 | Axis Indent, WLA Account, ICICI SR | none |
| `settlementAccountTypes` | 1 | Nodal, Escrow, Current, Virtual | remove the zod enum |
| `settlementCycles` | 1 | T+0, T+1, T+2 | remove the zod enum |
| `gstFilingFrequencies` | 1 | 2 | remove the zod enum |
| `accountOpeningTypes` | 1 | Individual, Firm Name | none |
| `tdsSections` | 1 | 194N, 194C, 194J, 194H | remove the zod enum |
| `staffExpenseCategories` | 1 | 8 (or merge into HRMS expense heads) | remove the zod enum |
| `overagePaymentTypes` | 1 | 5 | none |
| `bmBusinessModels` | 2 | Owned & Operated, Partner Operated | none |
| `bmShareRules` | 1 | 6 (None *(locked)*) | none |
| `payoutPlanTypes` | 1 | 3 | remove the zod enum |
| `incentiveBases` | 1 | 5 | none |
| `incentiveTxnTypes` | 1 | Cash, Non Cash, Both | remove the zod enum (optional) |
| `travelModes` | 1 | 5 | none |
| `expenseHeadCategories` | 1 | 4 | remove the zod + mongoose enum |
| `noticeTypes` | 1 (+ filter) | 5 | remove the zod + mongoose enum |
| `legalLinkStatuses` | 1 | 6 | none |
| `legalRevisionReasons` | 1 | 5 | none |
| `legalCourierDirections` | 1 | 3 | remove the zod + mongoose enum |
| `chequePartyTypes` | 1 | 6 | remove the zod enum |
| `chequeDispatchTo` | 1 | Hitachi, BOI, BOB | remove the zod + mongoose enum |
| `chequeDocTypes` | 1 | 2 | remove the zod enum |
| `legalOtherCategories` | 1 | 11 (Legal Notice *(locked)*) | remove the zod enum |
| `pvcModificationReasons` | 1 | 8 (OTHER *(locked)*) | remove the zod enum |
| `closureReasons` | 1 | 8 (Other *(locked)*) | remove the zod enum |
| `fnfOutstandingHeads` | 1 | 5 (ALF outstanding *(locked)*) | remove the zod enum |
| `fnfDeductionHeads` | 1 | 5 | remove the zod enum |
| `broadcastTypes` | 1 | 8 | none |
| `broadcastLanguages` | 1 | 4 | none |
| `broadcastApprovalLevels` | 1 | 3 | none |
| `pushAudiences` | 1 | 5 (use stable codes, because they are push topics) | none |
| `ticketCategories` | 1 | 6 | remove the zod + mongoose enum |
| `slaCategories` | 1 | 6 (Complaint Resolution *(locked)*) | remove the zod + mongoose enum |
| `escalationCategories` | 1 | 5 | none |
| `escalationChannels` | 1 | 9 | remove the zod enum |
| `orgUnitTypes` | 1 | 4 | remove the zod + mongoose enum |

That is about 95 new keys, which looks like a lot. Optional merges bring it to about 60:
- `dakEnvelopeTypes` + `dakRacks` + `dakTags` → one "Postal & Courier lists" group
- all `cb*` / `ftd*` keys → a "Disputes lists" group
- `legal*` keys → a "Legal lists" group

The admin UI should therefore **group keys by module**, not show one flat tab strip.

---

## 15. Top risks

1. **The backend rejects new values today.** About 45 B fields sit behind a `z.enum` and often a mongoose `enum` too. If the admin UI ships before these are relaxed, a newly added option will fail with 400 or a ValidationError on save. The worst cases:
   - Postal & Courier outward department (`courier/routes.ts:240`)
   - ALF purposes (`alf/routes.ts:13`)
   - CRA options (`forecast/routes.ts:15`)
   - Call purposes (`calling/model.ts:55`)
   - EOD categories / audit reasons (`eod/routes.ts:32,197`)
   - chargeback and FTD lists (`disputes/chargeback.ts:225,416`, `disputes/ftd.ts:35,308,323`)
   - notice types (`legal/model.ts:265`)
   - cheque types / dispatch-to / doc types
   - other-document categories
   - PVC modification reasons
   - closure reasons and FNF heads
   - ticket categories (`support/model.ts:9`)
   - SLA categories and org types (`setupcfg/model.ts`)
   - task departments (`tasks/model.ts:53`)
   - complaint-type engineer types
   - CLF payment types, SD deposit categories, settlement account types and cycles, GST filing frequency, TDS sections
   - staff expense categories, HRMS payment modes, expense head categories
   - plan model types / plan types / txn types
   - RP machine types, project site categories, dossier Onsite/Offsite
2. **`siteTypes` is already "editable" but is not dynamic.** The Categories screen lets an admin add a funding-model code, but `sites/routes.ts:37` rejects anything outside FFM / SF / CRA / BM, and 11+ BE modules branch on those codes. The same applies to `settlementTypes` codes (WLA / AXIS / ICICI) and `machineTypes` 'CRM'. Add a `locked` / `system` flag and block code creation for these keys.
3. **Reserved values hidden inside B lists.** Deactivating or renaming any of these silently breaks logic:
   - 'Other' / `Other…` prefix (EOD, closure, ALF, PVC, KYC)
   - 'Random audit'
   - 'Legal Notice'
   - 'Hamp Updated'
   - 'Complaint Resolution'
   - 'ALF outstanding'
   - 'Hand Delivery' / 'By Hand'
   - tisCreatedBy 'OTHER'
   - BM share rule 'None'
   - 'Direct Payroll'
   - SF nature of incident

   They need `locked: true` rows.
4. **Stored history.** Old records keep their old strings. Validation must accept a value that is *either* an active master value *or* the record's current stored value. Otherwise editing an old record fails after an option is deactivated. Masters must be **soft-deactivate only, never hard-delete**. This is the same rule the Category toggle already follows.
5. **Matching keyed on labels.** Broadcast departments are matched against `Employee.department`, broadcast states against `Franchise.state`, and push topics are built from the unit / dept / audience *labels*. Renaming a label breaks matching and push subscriptions. Store the **code** and show the name, or forbid renames on those keys.
6. **The same list exists in many places, and the copies have drifted:**
   - 5+ bank lists, 5 state lists, 5 entity-type lists, 5 department lists, 3 CRA lists, 4 courier lists
   - Marital status "Single" vs "Unmarried"
   - WF_MODULES: 19 in the FE, 21 in the BE
   - ALF type: Weekend vs Weekly

   Seeding has to merge and normalise these, or migrated data will show near-duplicates.
7. **Bugs and mismatches found during the scan.** None were fixed.
   - `districtsOf` returns cities.
   - validate.ts:204 checks 'Verified', which is not an option.
   - The SiteExpenses mode 'NEFT / RTGS' is not in the BE enum, and the mode is not sent at all.
   - Rules.tsx `negativeProfitTreatment` is free text in the FE but a BE enum.
   - The CbRecord funding-model select is dropped by the BE, and so is the CreateComplaint assignment team.
   - Email-template CC / BCC role chips are dropped in API mode.
   - The StaffMapping FE and BE disagree on allowed parents.
   - Inward courier ignores the dak master.
   - The dossier plan uses static PLANS.
   - The RP state field is never sent.
   - The Overage FE ignores the BE `/options` endpoint.
   - The TeamLeader form uses the fake `TEAM_LEADERS` list.
8. **Category key list is a hard enum.** `CATEGORY_KEYS` is a zod param enum and a mongoose enum. Every new master is a code release unless keys become data, for example a `category_keys` registry collection.
9. **Permissions.** Dak masters are writable by anyone with Postal / Courier Create rights, while Category masters need `requireMasterAccess()`. Decide which rule applies to the new masters. The proposal: admin-only for removal and rename, and allow an optional per-key "users may add inline" flag like ComboAdd.

---

## 16. Implementation plan

1. **Store: reuse the Category collection; do not create a new one.**
   - It already has key / code / name / description / category (parent) / active, an audit trail, bulk CSV, insert-only bulk and admin-only writes.
   - Extend `CategoryDoc` with:
     - `locked?: boolean`: system value; it cannot be deactivated, and its code and name cannot change.
     - `sort?: number`
     - `meta?: Record<string, unknown>`: behaviour flags such as `isCashAudit`, `dispatch`, `gstStateCode`, `icon` / `hint`.
   - Keep the `code` immutable. Records store the **name** today, so keep storing the name for B fields. For label-matched keys (#5 in §15) store the code.
   - Move dak `courier` / `documentType` into Category keys `couriers` / `dakDocumentTypes`. Keep `/courier/masters` and `/courier/meta` as a façade so ComboAdd keeps working, and copy `dak_master_values` in insert-only.
2. **Key registry.** Replace the `CATEGORY_KEYS` const enum with a `MASTER_DEFS` registry (code-side to start with), one entry per key:

   `{ key, title, module/group, parent?, auto prefix, allowInlineAdd, lockedCodes[], seed[] }`

   This drives the BE validation, the FE admin grouping and the seed. Later the registry can become a collection if the client wants to define new keys without a release.
3. **Seeding: insert-only and idempotent.** On boot, or on first GET per key, run the `SetupSeedMark` pattern from `setupcfg/model.ts`:
   - If no seed marker exists for the key, insert today's values (the FE const merged with the BE const and de-duplicated). Mark locked rows.
   - Then write the marker. Never re-insert after an admin deactivates something.
   - Also back-fill any distinct value already stored in the target collections, inactive or flagged `legacy`, so history stays valid.
   - Run it against the local/demo DB first. Never touch prod without an explicit go.
4. **BE validation: replace `z.enum(X)` with a master lookup.**
   - Add `lib/masters.ts`:
     - `masterValues(key)`: a cached (~60 s) set of active names, cleared on any category write.
     - `zMaster(key)`: zod `string().trim().max(n)`.
     - `assertMaster(key, value, { allowStored })`, called in the service after loading the record, so an unchanged legacy value passes.
   - Remove the matching mongoose `enum:` on those schema paths, keeping `type: String`.
   - Keep the FE / BE TS union types only for **C** fields.
   - Go module by module. Each change is one zod line, one schema line and one service call, plus a test:
     - new value accepted after it is added to the master
     - inactive value rejected on create
     - inactive value accepted when unchanged on edit
     - locked value cannot be toggled
5. **FE hook.**
   - Add `useMasterOptions(key, { current, fallback })` in `v2/src/lib/masters.ts`, built on the existing `categoryStore` / `useCategories()` (one GET `/categories` loads everything).
   - It returns active names sorted by `sort`, plus `current` when that value is inactive or legacy. Show such a value as "(inactive)".
   - Replace each hard-coded const usage (`ALF_PURPOSES`, `BANK_NAMES`, `mobile/banks.ts`, …) with the hook. Keep the const only as the seed and as an offline fallback.
   - Use it for the matching list-page filters too.
   - The mobile app uses the same hook, because the mobile screens already share the `@/data` stores.
6. **Admin UI.**
   - Generalise `sites/hub/Categories.tsx` into a **Masters** screen under System Configuration:
     - left rail grouped by module (Communication / Franchise / Projects / Operations / Finance / Legal / HR / System)
     - search across keys
     - per key: add, edit name / description, reorder, activate / deactivate, CSV upload / download
   - Hide "Add" for keys whose codes are locked (`siteTypes`, `settlementTypes`), and show a lock icon on locked rows.
   - Show a "used by N records" count before deactivation. This needs a per-key usage query defined in the registry.
   - Permission: the existing `requireMasterAccess()`. Keys with `allowInlineAdd` (couriers, dak document types) keep the ComboAdd "+ Add" for ordinary users.
7. **Rollout order** (each step is testable on its own):
   1. Registry + `locked` / `meta` / `sort` fields + seed engine + Masters screen, with **no** behaviour change.
   2. Wire the existing keys (banks, states, districts, craAgencies, machineTypes, engineerTypes, projectTypes, plans, vendors, couriers). These are mostly FE-only, because the BE accepts free strings there.
   3. New keys on free-string BE fields: no BE validation change, FE hook only. These are mainly franchise wizard, employee form, dak, legal free lists, push / broadcast and finance doc types.
   4. New keys behind zod / mongoose enums: BE relaxation per module with tests (the §15.1 list).
   5. Clean-up: delete the duplicated FE consts, retire the legacy `modules/franchiseApp`, and fix the mismatches in §15.7.
8. **Leave the C fields alone.** Where the client wants friendlier wording, allow editing the *label* only through a locked-code master. `siteTypes` already works like this, and it fits ticket priorities and ALF types if they are ever wanted. The stored code never changes.
