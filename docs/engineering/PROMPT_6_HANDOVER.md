# Prompt 6 handover note: Afro Food Inventory backend

Written 2026-12-07 from the repository, Git history, `DECISION_LOG.md`, `HANDOFF.md` and the test runs made in the working sessions. Where something could not be checked it is labelled **NOT VERIFIED**. No secrets or environment values are included.

**One-line status:** Prompts 0 to 5 are complete (Prompt 5 explicitly approved by the user). Prompt 6 (stock control) was implemented in `885353b`; the user's review decisions of 2026-12-07 are now implemented in a follow-up commit on `staging` (see the corrections box below and `git log`), which is **awaiting the user's review and approval**. Prompt 7 has **not** been authorised or started.

> **Final correction of 2026-12-10 (D-064).** An independent review showed a sale with a backdated `occurredAt` could take an expired batch unapproved. Events dated more than 24 h before the server received them are now flagged `clock_suspect` (never rejected), and a backdated sale is judged for expiry at the server's receipt time, so it cannot consume a batch that had expired by then without an Owner or Manager approval (D-063). Limitation: a genuine offline sale synced after more than 24 h is indistinguishable and arrives flagged for review. No migration.
>
> **Corrections of 2026-12-07 (supersede any older statement below).**
>
> - **Expired stock (D-063, Option C):** a sale never takes an expired batch without Owner or Manager approval (`POST /stock/:productId/batches/:batchId/approve-expired`, permission `stock.adjust`). The sale is still ingested and flagged `expired_stock`. Approval is a server-written append-only row in `expired_stock_approval` (**migration 0009**), audited as `stock.expired_allocation_approved`; it never changes the expiry date; it cannot be forged from an event payload. Applies to sales only (spoilage of expired stock stays allowed); approval is per batch.
> - **Movements** (`GET /stock/:productId/movements`): full for Owner and Manager; restricted operational view for an Attendant (no cost, counts, adjustments, variance, user/device ids). **Variance** (`GET /stock/counts/:sessionId/variance`): Owner and Manager only (`count.submit`); Attendant 403.
> - **Six decimal places** kept (validation max 6, half-up 6). **The PWA was not changed** and still rounds to four: it needs a separate update (six decimals, `expired_stock` flag, approve action, variance 403, restricted movements shape).
> - **Validation rules** approved: more than 6 decimals rejected; adjustment reason `other` needs a note of 3 or more characters.
> - **D-015 approved:** archive, never hard-delete products with stock history; offline events for an archived product are accepted and flagged `product_deleted`.
> - **Still open:** D-013, D-018. D-005 untouched (still "Proposed" in the log).

---

## 1. Project overview

**Purpose.** A backend API for an inventory app aimed at small food retailers (Nigeria-first; NGN, GHS, GBP, USD and EUR are supported currencies). It serves a separate offline-first PWA that records stock events on a phone and syncs them. The repository contains the backend only; no frontend or PWA code lives here.

**Stack (from `package.json`, README and the Dockerfile).**

- NestJS on Fastify 5, TypeScript 6, Node >= 24.7 (D-031, uses built-in `crypto.argon2`).
- PostgreSQL 17 with Kysely 0.29 (query builder) and `pg`; hand-written SQL migrations (up and down files).
- zod 4 for sync-event validation, `jose` for JWTs.
- Vitest 5 for unit and integration tests; pnpm 9; Docker; GitHub Actions (`.github/workflows/ci.yml`).
- OpenAPI is generated to `openapi/openapi.json` and a TypeScript client schema to `clients/typescript/schema.d.ts`; both have drift checks.

**Architecture.** A modular monolith: one NestJS app plus a worker entry point. All stock-affecting writes go through one path, `POST /sync/events` (D-001, "Modular monolith, single write path for stock", status Proposed in the log, built that way). Stock is **never stored as a balance**: stock levels, batches, FEFO allocations and count variance are recomputed by replaying the append-only `stock_event` log on every read (D-060, D-061).

**Multi-tenant model.** Many independent businesses share one database. Isolation is enforced twice: PostgreSQL forced row-level security keyed by the `app.business_id` setting (tables use a composite tenant key), and in the application (every request runs inside a business-scoped transaction). The runtime database role has no UPDATE, DELETE or TRUNCATE on `stock_event`, and triggers block everyone else (error code AF001).

**Roles** (source of truth `src/modules/auth/rbac/permissions.ts`, mirrored in `docs/engineering/PERMISSIONS_MATRIX.md` with a test that fails on drift):

- **Owner**: exactly one per business (database-enforced). Same operational rights as Manager, plus managing Managers.
- **Manager**: any number per business. Receives stock, adjusts, submits counts, edits the catalogue, reports, exports, manages Attendants.
- **Attendant**: records sales and spoilage and may enter counts; cannot receive stock, adjust stock, submit counts, archive records, or see cost, margin or stock value (a response interceptor strips cost fields by name for any role without `cost.view`).
- **Operators** run the platform through audited commands and hold no role inside a business. Registration is invite-only during the pilot and Owner recovery needs two distinct authenticated operators (D-039, D-042, D-043).

---

## 2. Prompt history

| Prompt  | Scope (what the repository shows)                                                                                                                                                                                         | Status                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 0 and 1 | Planning and decision work that produced the decision log, requirements traceability and architecture documents. **NOT VERIFIED:** the exact scope of each prompt; the repository does not label them.                    | Described by the user as completed; individual approval records **NOT VERIFIED**        |
| 2       | Backend foundation: NestJS, PostgreSQL, Docker, CI, data model and migrations (`4283b29`, `9f3e981`; migrations 0001 and 0002)                                                                                            | Completed                                                                               |
| 3       | Authentication, invitations and role-based access, invite-only registration, operator recovery, progressive sign-in delay (`f9b0046`, `892dce8`, `507e3d5`; later tightened to two-person recovery and email-bound codes) | Completed                                                                               |
| 4       | Catalogue: product search and reads, categories, seeded catalogue, bulk add, unit conversion, photos (`195886c`)                                                                                                          | Completed                                                                               |
| (D-053) | Decisions on used units, photo storage, decimal strings (`efb5059`, migration 0007)                                                                                                                                       | Implemented and verified                                                                |
| 5       | Event ingestion, idempotency, projection, delta pull, conflicts (`000752d`, migration 0008), then D-057 (`809b7b2`) and the delta/audit fix (`f9cbdde`)                                                                   | **Approved by the user** (stated in the Prompt 6 instruction)                           |
| 6       | Stock control: stock-in, adjustments, spoilage, FEFO, counts (`885353b`)                                                                                                                                                  | **Implemented, pushed, CI green. Awaiting user review and approval. Not yet approved.** |
| 7 to 11 | Not started                                                                                                                                                                                                               | Not authorised                                                                          |

Another contributor's commit `a388ba4` ("sync API for the PWA") arrived through `main`; Prompt 5 built on it rather than rewriting it.

---

## 3. Current implementation (Prompt 6)

**Principle:** nothing new writes stock. Stock-in, adjustments, spoilage and counts are events posted to `POST /sync/events`, validated, appended under a per-business row lock on `sync_state` (which also allocates the server `seq`), and replayed on read.

### What was built (commit `885353b`)

- **Stock-in:** supplier, purchase order and batch references must belong to the same business (`unknown_supplier`, `unknown_purchase_order`); a batch id can be used by one delivery only (`duplicate_batch`). The event keeps unit id, quantity, base quantity (the conversion snapshot), cost, expiry date, supplier. A unit that is not the product's, or a base quantity that is not quantity times factor, is stored and flagged `unit_mismatch` (flag, never edit).
- **Adjustments:** reason required from `found`, `correction`, `returned`, `other`; `other` needs a note of 3 or more characters. Optional unit snapshot (`unitId`, `qtyDelta`) is checked against the unit factor. Corrections are new events.
- **Spoilage, expiry, waste:** reasons `expired`, `spoiled`, `damaged`, `pests`, `theft`, `other`. Optional `batchId` takes the loss from that batch first, then FEFO covers the rest (`unknown_batch` if the batch is not a delivery of that product in this business). Attendants may record it and see no value.
- **FEFO** (rule unchanged, now pinned by tests): earliest expiry first; batches without expiry after all dated batches (no date is invented); tie by delivery time, then by the delivery event's replay position (event id when times are equal); exhausted batches skipped; **expired batches are not skipped** (physically present stock is allocated like any other, consistent with D-006); stock without a batch (positive adjustments, positive count variance) is used after all batches; a shortfall is an allocation with no batch and, for sales, a `negative_stock` flag.
- **Concurrency:** writers of one business are serialised by the `sync_state` row lock, and allocation is a replay of the committed log, so two requests cannot allocate the same quantity.
- **Counts:** the server replays on-hand stock at the count's `(occurredAt, id)` position as the expected stock; the device's `expectedBase` is stored and never used. Variance is counted minus expected. A late event dated before an already stored count is applied and flagged `out_of_order`; the variance is recomputed on the next read. A count settles open oversell flags for its product. Only Owner and Manager submit counts (`count.submit`).
- **Validation tightening (D-062):** event quantities may have at most 6 decimal places (a value counts as more than six only if it is further than 1e-9 from its six-place rounding, so `3 x 0.1` float noise is accepted). Projection arithmetic now rounds half-up at 6 places (it was 4, inherited from the PWA port).

### New API endpoints (quantities are exact decimal strings; cost fields removed for roles without `cost.view`; **access rules corrected 2026-12-07**: movements is role-shaped, variance needs `count.submit`, and `POST .../approve-expired` was added, see the box above)

- `GET /stock/:productId/movements`: every recorded event of a product in replay order. Per entry: event id, type, `occurredAt`, `receivedAt`, `seq`, user and device ids, signed `deltaBase`, `reason`, `note`, `batchId` and `expiryDate` (deliveries), `reversesEventId` (voids), `voided` (sales), `outOfOrder`, FEFO `allocations` (batch id or null, quantity, cost per base unit only for cost-permitted roles), and for counts `expectedBase`, `countedBase`, `reportedExpectedBase`. 404 for an unknown or other-tenant product; 400 for a non-UUID id.
- `GET /stock/counts/:sessionId/variance`: one line per count in the session: `eventId`, `productId`, `occurredAt`, `seq`, `countedBase`, `expectedBase`, `reportedExpectedBase`, `varianceBase`, `outOfOrder`. 404 for an unknown session or another tenant's session; `sessionId` must be 1 to 100 characters.
- Existing routes (`POST /sync/events`, `GET /sync/pull`, `GET /stock`, `GET /stock/:productId/batches`, `GET /sync/conflicts`, `POST /sync/conflicts/:id/resolve`) keep their shapes; the pull and `GET /stock` still return JSON numbers.

### Important files

- `src/modules/inventory/schemas.ts` (event validation), `inventory.service.ts` (ingestion, reference checks, movements, count variance), `inventory.controller.ts` (routes), `domain/projection.ts` (replay, FEFO, void ordering, movements trail), `domain/contract.ts` (types), `domain/decimal.ts` (new, decimal strings), `domain/reports.ts` (rounding rename only).
- Tests: `src/modules/inventory/domain/stock-control.test.ts` (new, 21), `projection.test.ts` (10, from D-057), `test/integration/stock-control.test.ts` (new, 34), `test/integration/sync.test.ts` (42); route tables extended in `rbac.test.ts` and `test/unit/openapi.test.ts`.
- Generated: `openapi/openapi.json`, `clients/typescript/schema.d.ts` (additive diff: 254 insertions, 0 deletions).
- Docs: `DECISION_LOG.md` (D-061, D-062), `ARCHITECTURE.md`, `REQUIREMENTS_TRACEABILITY.md`, `TEST_STRATEGY.md`, `HANDOFF.md`.

### Database changes

**Prompt 6 itself (`885353b`) added none. The 2026-12-07 corrections add `0009_expired_stock_approval` (renumbered `0010_expired_stock_approval` on 2026-12-12 when main's `0009_count_review` was merged)** (table `expired_stock_approval`, the `expired_stock` conflict kind, append-only guard, forced RLS). Migrations up to `885353b`: `0001_tenancy_identity`, `0002_catalogue_inventory`, `0003_identity_access`, `0004_operator_access`, `0005_sync_api`, `0006_operator_identity`, `0007_unit_immutability`, `0008_sync_changes`. The `count_session` and `count_line` tables and the `count_started`, `count_line`, `count_submitted` event types exist from migration 0002 but are **unused**: the PWA sends one `count` event per product.

---

## 4. Testing and verification

Everything below was actually run on the final code (commit `885353b`) on the user's Windows machine with PostgreSQL 17 in Docker (Git Bash, pnpm 9). No code changed after these runs.

| Check                                     | Command                                                                                                                    | Result                                                                                                                       |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Unit tests                                | `pnpm test:unit`                                                                                                           | **Passed: 24 files, 451 tests** (430 before Prompt 6)                                                                        |
| PostgreSQL integration tests              | `pnpm test:integration`                                                                                                    | **Passed: 18 files, 674 tests** (632 before Prompt 6); each file uses its own throw-away database; 0 leftover test databases |
| RBAC                                      | `test/integration/rbac.test.ts`                                                                                            | Passed, 186 (178 before; the new routes add cases)                                                                           |
| OpenAPI                                   | `test/unit/openapi.test.ts` plus `node dist/scripts/generate-openapi.js --check` and `pnpm client:check`                   | Passed, 10; both checks up to date                                                                                           |
| Migrations                                | `migrations.test.ts` (17), `schema-drift.test.ts` (2); manual `migrate up`, `down 8`, `up`, `status` on a scratch database | Passed; nothing pending; scratch database dropped                                                                            |
| Isolation                                 | `isolation.test.ts`                                                                                                        | Passed, 38                                                                                                                   |
| Other relevant files                      | `sync` 42, `units` 13, `catalogue` 23, `stock-control` 34                                                                  | Passed                                                                                                                       |
| Format, lint, typecheck, build            | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`                                                           | All passed                                                                                                                   |
| Docker image                              | `docker build -t afro-inventory-backend:local .`                                                                           | Exit 0                                                                                                                       |
| Secret scan                               | gitleaks (Docker image) on the repository                                                                                  | No leaks found                                                                                                               |
| Mutation checks (by hand, files restored) | named-batch preference removed; supplier validation removed; rounding put back to 4 places                                 | Each was caught by the new tests                                                                                             |

**CI:** GitHub Actions run **47828668781** for commit `885353b`: completed, **success**. URL: https://github.com/descmd1/Neo-lab-backend/actions/runs/47828668781. **NOT VERIFIED:** the per-job list and which steps were skipped (the GitHub API rate-limited the lookup and the `gh` CLI is not installed).

**Not run or not available:** there is no separate end-to-end suite (the integration tests call the real HTTP app against PostgreSQL). Upgrade from the **real staging database** was not tested because it is not reachable from the working machine; upgrade coverage rests on the migration tests that upgrade from earlier schemas with data. No load test has been run.

**Failures during the work, for honesty:** the first full run after adding the routes failed the OpenAPI and RBAC route-inventory tests until the two new routes were added to their tables. Three of my own new tests had mistakes (a fractional cost in a helper, a batch arithmetic slip, a lint rule); the tests were corrected, not the code. No unresolved failures.

---

## 5. Architecture and approved decisions

Authoritative text is `docs/engineering/DECISION_LOG.md`; this is a summary and does not replace it. **Status as recorded in the log; do not reinterpret.**

- **D-002 Event ordering and conflicts: Approved (rev. 2), amended 2026-12-06 by D-057.** Server `seq` is authoritative for ingestion (idempotency, first writer wins, pull cursor, audit order, late-arrival detection). Stock replays in `(occurred_at, id)` order. Flags, never edits; events immutable; compensating events for corrections. Late event before a stored count: applied and flagged `out_of_order`. Count variance at the count's replay position. The PWA must mirror the replay and void-ordering rules.
- **D-004 Quantities and conversion: Approved with correction (rev. 2).** `numeric(20,6)` base-unit quantities, factors positive and at most 6 decimals, product-specific factors only, no cross-product or weight/volume conversion, half-up rounding at 6 places, events snapshot the factor, used units never edited in place.
- **D-005 Money: Proposed** (needs confirmation of sale-price semantics). Integer minor units, currency fixed per business, half-up rounding, no floats for money; sale value visible to all roles, cost and margin owner/manager only. Open sub-question: may attendants change price from the default.
- **D-006 Negative stock and count variance: Approved (rev. 2).** Never reject a physically happened sale for lack of stock; projection goes negative, the shortfall is flagged `negative_stock`; unknown cost is not zero; a count settles oversell.
- **D-013 Data retention, deletion, append-only events: OPEN. Explicit approval required.** No automatic hard deletion, no retention period, no purge job, no erasure feature. Events stay immutable. Staff removal is deactivation only. **Not implemented.**
- **D-015 Archived products (tombstone): Approved 2026-12-07**, behaviour built: no hard delete once a product has events; offline events for an archived product are accepted and flagged `product_deleted`; sync pull marks archived products with `deletedAt`.
- **D-018 Hosting, CI, backups: OPEN.** Where staging and production run, managed Postgres, object storage, Sentry, alert destination, backup policy are all undecided. **Not implemented; no hosting, infrastructure or backup-provider choice has been made.**
- **D-030 Brute-force protection:** in-memory progressive delay accepted for the **single-instance pilot** (implemented, approved via D-044). **Redis- or PostgreSQL-backed limiting is REQUIRED before running more than one API instance. Do not scale out before it is built.**
- **D-031 Node >= 24.7** (built-in Argon2id).
- **D-032 Tokens:** HS256 access JWT (15 min, no role inside; role and user state read from PostgreSQL per request), single-use rotating refresh tokens with hashed storage, absolute session lifetime, reuse revokes the session. A client that loses a refresh response is signed out (accepted).
- **D-035 Owner recovery:** manual through an audited operator command; **superseded** by D-043 and D-045.
- **D-039 Registration is invite-only during the pilot**; D-042 registration codes (email-bound).
- **D-043 Owner recovery needs two distinct, independently authenticated operators.** If a second is unavailable, recovery waits; no override or break-glass.
- **D-044 Progressive delays** instead of a hard lock-out (values approved 2026-12-06).
- **D-053 Unit and quantity contracts (decided; implemented as D-054 to D-056):** a changed conversion factor on a unit already referenced by stock events returns HTTP 409 `unit_in_use` and needs a new unit row; the S3-compatible storage abstraction is kept with no invented provider (production presigned upload deferred; D-016 stays Assumed); new contracts use exact decimal strings while existing PWA contracts keep numbers.
- **D-057 Stock replay order: decided 2026-12-06 (Option A).** `(occurred_at, id)` for replay, `seq` for ingestion and cursors. A `sale_void` is replayed at the later of its own time and its sale's time, ranked after other events at that time, so it never precedes its sale (also for ties and future-dated sales). Known limitations stated in the log: **no past-dated clock check** (deferred by the user, no threshold chosen); a far-future sale still lands after a later count (only `clock_suspect` guards it); reports still bucket by `occurredAt`.
- **D-061 Stock control (Prompt 6):** records what is built and the rules that stayed as they were (stock-in references, FEFO order and expired-batch handling, concurrency, spoilage reasons, adjustment note rule, count behaviour). Not built on purpose: a separate count-session workflow, stored projections, alerts, reports.
- **D-062 Prompt 6 event extensions and tightened validation (additive; flagged for the user's review):** optional `batchId` on spoilage; optional unit snapshot on adjustments; six-decimal limit; note required for adjustment `other`; six-place projection rounding; the two new read endpoints; no money value computed for variance (needs float money or an unapproved costing rule).
- Related approved items: D-054 (used-unit freeze, migration 0007), D-055 (decimal strings on new contracts), D-056 (photo storage abstraction), D-058 (delta pull by change cursor, migration 0008; a delta is never cut), D-059 (idempotency conflict and new flag kinds), D-060 (read endpoints and deviations).

---

## 6. Known limitations and outstanding risks

**Confirmed (from the code, tests or decision log):**

- **PWA dependencies** (D-062, D-057): the PWA must mirror the void-ordering rule; tolerate the new rejection codes (`bad_payload` for more than six decimals or an `other` adjustment without a note, `unknown_supplier`, `unknown_purchase_order`, `unknown_batch`, `duplicate_batch`); handle `out_of_order`, `clock_suspect`, `unit_mismatch` flags and the 409 `unit_in_use`. The PWA's own projection rounds to 4 places while the server now rounds to 6, so a last-digit difference is possible on quantities with 5 or 6 decimals.
- **Behaviour changes for existing clients:** an offline adjustment queued with reason `other` and no note is now rejected; events with more than six decimals are now rejected. The note rule was deliberately not applied to spoilage.
- **Expired batches (resolved 2026-12-07, D-063):** no longer allocated to sales without management approval. Scope choices awaiting confirmation: sales only; per-batch approval; `stock.adjust` reused; an unapproved shortfall lowers on-hand but not the expired batch until approved. Product archiving is not written to the audit log (the audit log covers auth and sync actions only); that was not changed.
- **Past-dated clock check not built** (deferred by the user); far-future-dated events can distort later counts; reports bucket by `occurredAt`.
- **No money value for count variance** and no cost valuation of adjustments was built.
- **Projection is recomputed on every read** (no stored projection), so read cost grows with history; revisit once load is measured. No load test yet (BE-22).
- **Event-id collision across businesses:** an event id already used by another business fails the whole batch with 409 (client bug or attack; no data leaks). A test relies on this to prove whole-request rollback.
- **Single-instance limit (D-030):** in-memory rate limiting; do not scale out before shared limiting exists.
- **Photo storage:** only `local` and `none` adapters; no S3 adapter or provider chosen (D-016, D-018).
- **Unused schema:** `count_session`, `count_line` and the `count_*` event types; the unused `batch` table (batches are derived by replay).
- **Documentation debt:** `ARCHITECTURE.md` still names a `conflict_flag` table where the real table is `sync_conflict`, and parts of its section 4.3 describe stored projection tables; a note was added saying the system is built as compute-on-read. Not corrected further.
- **Git history:** staging contains an earlier merge of `origin/main` (`4c7a850`), made before the restriction "do not merge main into staging" was set. No merge has been made since.

**Infrastructure limitations:**

- Development runs on a single Windows machine with Docker Desktop. The Docker data disk (VHDX) grew to about 23 GB and was compacted to about 6 GB on 2026-12-06; it will grow again with test databases. Compaction scripts and a development-database backup sit in an `afro-backups` folder in the user's profile (outside the repository). C: had about 28 GB free at last check.
- Docker Desktop must be running for integration tests; it stopped once after a restart and was restarted.
- No staging or production deployment exists from this work (D-018 open).

**Needs verification (NOT VERIFIED):**

- CI per-job and skipped-step detail for run 47828668781.
- Upgrade of the real staging database schema.
- Exact scope of Prompts 0 and 1, and whether Prompts 0 to 4 each had a formal approval (the user's statement is that Prompts 0 to 5 are completed).
- Whether D-005, shown as "Proposed" in the log, was approved elsewhere (D-015 is now approved).

**Decisions awaiting the user:** confirm the D-063 scope choices above; D-005 sale-price question; D-013 and D-018 (open).

---

## 7. Git and repository status

- **Branch:** `staging`.
- **Final commit:** `885353bd26bffdceb7071b3256ad0f45a68080d3` ("feat(stock): stock-control rules, movements and count variance reads (Prompt 6, D-061, D-062)").
- **Pushed:** yes, to `origin/staging` only (`f9cbdde..885353b`). Local HEAD equals `origin/staging`. Remote: `https://github.com/descmd1/Neo-lab-backend.git`.
- **Author and committer** of every commit in the Prompt 5 and 6 work: `Agholor David <agholordavid19@gmail.com>`. No Claude co-author or attribution lines in the commit messages or repository.
- **Working tree:** clean at the time of writing. This handover file is new and **uncommitted**.
- **`main`:** not modified, merged into, or pushed to during Prompt 5 and 6 (local view of `origin/main` is `a388ba4`; staging is 11 commits ahead). No staging-to-main merge, no force-push, no production deployment.
- **Repository restrictions in force:** work only on `staging`; push only to `origin/staging`; never push or merge to `main`; no force-push; no production deploy; do not commit `.claude/`, `.env`, `.env.*`, `.envs/` or credentials; preserve local secret files; no Claude files, wording or attribution in the repository; commit identity as above; check author, committer and message before committing; do not claim a check passed unless it was run.

---

## 8. Next steps

1. **Prompt 6 review status: corrections implemented, awaiting the user's review. Not approved.** The user should confirm the D-063 scope choices. If the user finds a defect, it must be explained and approved before any change.
2. Optional housekeeping before approval: commit or discard this handover file (not committed); read the CI run page for per-job detail.
3. **Prompt 7 scope (per the user): alerts and notifications** (requirement BE-18 "Alerts engine + web push": `POST /push/subscriptions`, `GET /alerts`, `PATCH /alerts/:id`; depends on reports groundwork per the traceability table). **Prompt 7 has NOT been authorised and has NOT been started.** There is an existing `GET /alerts` route in the inventory controller from the sync API on `main`; its relationship to Prompt 7 is **NOT VERIFIED**.
4. **Remaining prompts through Prompt 11: titles and scopes are NOT VERIFIED** (they are not in the repository). Requirement groups still unbuilt according to `REQUIREMENTS_TRACEABILITY.md`, as a guide only and not an authoritative prompt list: BE-18 alerts and web push; BE-19 reports API; BE-20 CSV export; BE-21 security and compliance (backups, export, blocked by D-013 and D-018); BE-22 load test and indexes; BE-23 monitoring; and later items BE-24 WhatsApp digest, BE-25 suppliers and purchase orders, BE-26 recipes, BE-27 multi-location. Do not start any of them without explicit approval.
5. Rules for the next assistant: continue from the repository state, not from this note alone; keep D-013 and D-018 open; keep every repository restriction above; run the checks yourself and report only real results.
