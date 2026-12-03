# Decision Log

Status values: **Given** (stated by product/user), **Approved** (user approved, possibly with corrections), **Proposed** (my recommended default, awaiting explicit approval), **Open** (needs an answer), **Assumed** (non-blocking, I proceed on the default and flag it).
Date: 2026-12-03 (rev. 2 after product review). There is still no application code.

Rev. 2 approval basis: the user wrote "most of the proposed defaults are approved" and then corrected or decided D-002, D-004, D-006, D-007, D-009, D-010, D-012, D-013. Those are marked Approved/Open below as stated. I treat the remaining Proposed defaults (D-001, D-003, D-005, D-008, D-014, D-015, D-016, D-017, D-019) as approved by that blanket statement, except where noted, and I will flag anything I later find to be wrong rather than silently deviating. D-011 (auth) was later approved with its defaults (Prompt 3). D-018 (hosting/backups) remains Open.

## Given (from the operating contract, PRD and Task Plan)

- D-000a NestJS + PostgreSQL modular backend; separate Next.js PWA (no frontend work here).
- D-000b Money = integer minor units; one currency per business from NGN, GHS, GBP, USD, EUR.
- D-000c Stock = append-only events; projections reproducible by replay; idempotent by client UUID; conflicts are flagged, never overwritten.
- D-000d P0 = BE-01..BE-23. BE-24..27 are P1/pilot and are not built unless approved.

## Contradictions found

| #   | Contradiction                                                                                                    | Resolution / handling                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-1 | PRD: ~10 weeks to P0, 10 pilot shops. Task Plan: 6 weeks, 3 pilot shops at prod go-live.                         | Engineering plans to the Task Plan's **scope** (34 backend days). The calendar is a product call. Plan also notes a Dec 7 start puts Christmas/New Year in weeks 3-4 (the plan's own warning). Not blocking; I will report schedule risk, not absorb it by cutting tests. |
| C-2 | Launch market open (Nigeria vs diaspora) but five currencies are supported.                                      | Support all five (cheap: a currency table with exponent 2). Market affects defaults only: timezone, seed-catalogue wording, payments. Not blocking. See D-014.                                                                                                            |
| C-3 | Barcode undecided; plan assumes no counter scanning, optional SKU only.                                          | Store optional `sku` and `barcode` (trimmed, partial unique per business when present), searchable. No scanning-specific endpoints. Assumed, not blocking.                                                                                                                |
| C-4 | Payments undecided and "can wait".                                                                               | No billing/payment code in P0. Free-tier limit (100 products) is a config flag, default off. Assumed.                                                                                                                                                                     |
| C-5 | Recipes P1 in table and plan, but a core user story describes them.                                              | Treat as P1 (D-008). Confirm.                                                                                                                                                                                                                                             |
| C-6 | Suppliers P1, yet BE-02 schema lists `supplier` and stock-in/FE-11 reference a supplier.                         | Minimal supplier in P0, stock-in only (D-007, approved).                                                                                                                                                                                                                  |
| C-7 | POS integration vs replacement open.                                                                             | Assume **replace**; no POS integration surface in P0. Assumed.                                                                                                                                                                                                            |
| C-8 | Plan says offline counts must work (FE-13), but count variance basis against late-syncing events is unspecified. | D-006.                                                                                                                                                                                                                                                                    |
| C-9 | Plan needs sales and margin reports but defines no sale price or sale entity.                                    | Traceability gap #1; see D-005.                                                                                                                                                                                                                                           |

## Decisions

### D-001 Modular monolith, single write path for stock — Proposed (low risk)

One NestJS app + worker entrypoint. All stock-affecting writes go through `POST /sync/events`. **Why:** one atomic path for idempotency, ordering, FEFO, audit. **Alternative:** separate REST endpoints per movement (duplicates validation, two paths to keep consistent). **Impact if rejected:** BE-14/15/17 become thin REST adapters over the same inventory service; low cost.

### D-002 Event ordering and conflict semantics — **Approved (rev. 2)**

Invariants the user required, restated as testable rules: (I-1) an offline sale is **never discarded** for lack of recorded stock, a stale catalogue, an archived product or a clock problem; (I-2) the same event is **never applied twice**, however many times or from whichever device it is delivered; (I-3) every inconsistency is **flagged, not silently overwritten or "fixed"**; no event payload is ever modified.
Rules:

- Canonical order = server-assigned per-business `seq` (ingest order). `occurred_at` is client-reported, kept for reporting/display/audit, never used to reorder history. **Why:** cheap Android clocks are wrong; replaying in `occurred_at` order would retroactively rewrite FEFO allocations and past reports.
- Client timestamps more than 24 h in the future, or older than the device's last successful sync minus a configurable window, are stored as-is and flagged `clock_suspect`; reports use `received_at` for such events.
- Late-arriving event whose `occurred_at` precedes a count already ingested for the same product (offline sale made before a count that was physically done after): applied, and flagged `needs_review (overlaps_count)` instead of silently absorbed. Owner resolves with a compensating adjustment.
- Idempotency key `(business_id, client_event_id)`. Same id + identical payload = `duplicate` (not re-applied, original result returned). Same id + different payload = reject that event with `idempotency_conflict`, never overwrite, and record an audit/conflict row so the divergence is visible. A sale rejected only for being invalid (malformed, unknown product id, wrong tenant, forbidden role) cannot be preserved, but the rejection is returned per event and logged so the client keeps it in its outbox for review rather than dropping it.
- Event payloads are immutable; "edit/undo" is a compensating event referencing the original (`reverses_event_id`).
  **Alternatives:** event-time ordering with re-projection (accurate but reallocates history, heavy); last-writer-wins (forbidden by the contract).

### D-003 Per-business serialization and change cursor — Proposed (technical)

Ingest and catalogue/unit writes allocate `change_seq` while holding a per-business row lock inside the transaction. **Why:** monotonic cursor, no skipped rows, deterministic FEFO. **Cost:** per-business write serialization (fine at pilot scale; measured in BE-22). **Alternative:** global bigserial + commit-visibility tricks (fragile).

### D-004 Quantity precision, unit conversion, rounding — **Approved with correction (rev. 2)**

Correction: **conversion factors are product-specific.** There is no global unit table and no assumed weight/volume relationship (a cup of garri is not a cup of rice; 1 kg is not a fixed number of cups or litres). The server never converts between units of different products, and never converts across a product's units except through that product's own declared factors. Unit names ("cup", "bag") are labels only; a factor lives on a `(product, unit)` row. A unit label is free text per product (no built-in kg/litre/g catalogue that implies cross-conversion). Decimal precision is preserved end to end (no floats), and the factor used is snapshotted on each event so changing a factor later never alters history.

- Quantities in base unit, `numeric(20,6)`; decimal strings on the wire.
- Each selling unit has `factor` = base units per one selling unit, for that product only, `numeric(20,6)`, must be `> 0`, max 6 dp. The base unit has factor exactly 1 and cannot be removed or re-based once events exist. Units with events are never edited in place: change = new unit row, old one deactivated, so history stays correct (events also snapshot the factor).
- Conversion `base = round_half_up(qty x factor, 6)`. Display conversion back to a selling unit is a client concern and may be rounded for display only; the API returns exact decimals.
- Inexact ratios (1 bag = 220 cups -> 1 cup = 0.227272.. kg) are the realistic problem: 6 dp loses <= 0.0000005 base units per event. Recommended mitigation: let the owner choose the **smallest practical unit as base** (cup, not kg) so factors are whole numbers. The weekly count reconciles residual drift.
- Reject quantities with more than 6 dp, zero, or negative (direction comes from event type).
  **Alternative:** rational (numerator/denominator) factors, exact but unusual UX/complexity.

### D-005 Money rules — **Proposed (needs confirm of sale-price semantics)**

- bigint minor units; currency on the business, immutable once the first event exists.
- Rounding: half-up to the minor unit at each money-producing step (line total = `round(unit_price_minor x qty)`; batch cost share per D-004/ARCHITECTURE 4.4 with exact remainder on the last draw). No floats; lint-banned in money modules.
- Sale lines carry `unit_price_minor` as actually charged (attendant can discount). The server stores it; it does not recompute from a catalogue price. Sale value is visible to all roles; **cost and margin are owner/manager only**.
- Open: should an attendant be allowed to change price from the default? (default: yes, record it.)

### D-006 Negative stock and stock-count variance — **Approved (rev. 2)**

Rule: **never reject a physically-happened sale for lack of recorded stock.** Accept, let projection go negative at the product level, allocate the shortfall to an `unbatched` line (unknown cost), raise `negative_stock` flag, and let a later stock-in or count resolve it. Margin for unbatched lines is reported as "cost unknown", not zero. Variance for counts = `counted - expected`, expected taken at the count event's `seq` position; late events overlapping the count window are flagged per D-002.
**Alternatives:** reject at ingest (breaks offline), or clamp to zero (hides loss; violates "reproducible from events").

### D-007 Minimal supplier in P0 — **Approved, narrowed (rev. 2)**

Only what stock-in needs: `supplier(id, business_id, name, created_at)`, `POST /suppliers` and `GET /suppliers` (tenant-scoped, owner/manager), and optional `supplier_id` on the `stock_in` event (validated to belong to the same business). Nothing else in P0: no update/archive/delete, no contact details, purchase orders, cost-history API, lead time or supplier reports. All of that is BE-25 (P1). Known limitation accepted: a misspelled supplier name cannot be edited until P1.

### D-008 Recipes stay P1 — Proposed

Not built. Event model leaves room (`recipe_sale` reserved; ingredient deduction would be derived child events). **Confirm** since a core user story and the restaurant persona depend on it; pilot shops that are restaurants will not get it until after go-live.

### D-009 No location table in P0 — **Approved: not introduced (rev. 2)**

I could not justify a `location` table for any P0 requirement: every P0 requirement is satisfied at business level, and the PRD makes multi-location P1. So **no `location` table, no `location_id` columns, no location endpoints in P0.** This reverses my earlier proposal.
Honest cost for P1 (BE-27): adding `location_id` to the append-only `stock_event`, `batch` and projection tables needs a migration with a backfill to a per-business default location. The append-only trigger must be bypassed for that one migration only (a migration-scoped, reviewed exemption; events themselves are not altered in meaning). Adding a nullable column and backfilling is routine in Postgres; this is accepted as a P1 task. Mitigation that costs nothing now: all stock queries go through the `inventory` module, so there is one place to add the dimension.

### D-010 ORM / query layer — **Approved (rev. 2)**

**Kysely + PostgreSQL with hand-written SQL migrations.** Reasons unchanged: append-only triggers, RLS, `numeric`, `FOR UPDATE`, advisory locks and `ON CONFLICT` are first-class SQL, while typed queries still catch column mistakes. Migrations are numbered `.sql` files (up and down) applied by a small runner; the app never runs migrations at boot. Generated DB types (`kysely-codegen` or equivalent) are checked in CI against the migrated schema.

### D-011 Auth identity and password reset — **Approved with the defaults below (implemented in Prompt 3)**

Proposal: owner signs up with email + password; staff are invited by the owner with a one-time code/link (shared manually, e.g. over WhatsApp) and sign in with email **or** phone (E.164) + password, since many attendants have no email. No SMS/OTP provider in P0. Password reset: staff reset by owner; owner reset by email link, which requires an email provider. JWT access (15 min) + rotating refresh (hashed, reuse detection), per-device. Argon2id. **Approved:** the defaults above. **Still open inside D-011:** an email provider for owner self-service password reset. It is NOT implemented; in the pilot an owner who forgets their password needs a manual reset (D-035).

### D-012 Role permission matrix — **Approved with corrections (rev. 2)**

Principle: **Owner and Manager are identical for normal business operations.** The only Owner-only capability is managing Managers. No other Owner-only restriction exists unless you explicitly add one.

| Capability                                          | Owner                            | Manager | Attendant                                                |
| --------------------------------------------------- | -------------------------------- | ------- | -------------------------------------------------------- |
| Record sale                                         | yes                              | yes     | yes                                                      |
| Stock-in (delivery)                                 | yes                              | yes     | no (see note 1)                                          |
| Spoilage / damage                                   | yes                              | yes     | yes (reason required, value hidden)                      |
| Adjustment                                          | yes                              | yes     | no (see note 1)                                          |
| Stock count: run and submit                         | yes                              | yes     | count entry yes; submit/post adjustments no (see note 1) |
| See cost, margin, stock value, count variance value | yes                              | yes     | **never**                                                |
| Create / edit products, units, suppliers            | yes                              | yes     | no                                                       |
| Delete / archive records (products, etc.)           | yes                              | yes     | **never**                                                |
| Reports and CSV export                              | yes                              | yes     | no                                                       |
| Invite / remove / edit **attendants**               | yes                              | yes     | no                                                       |
| Add, remove, promote or demote **Managers**         | **yes (only)**                   | **no**  | no                                                       |
| Change ownership, or grant/revoke manager privilege | **yes (only)**                   | **no**  | no                                                       |
| Business settings (name, timezone), data export     | yes                              | yes     | no                                                       |
| Account/business deletion                           | not implemented in P0, see D-013 |         |                                                          |

Rules that follow: the Owner role itself cannot be assigned, removed or demoted through the staff API (ownership transfer is out of P0 scope; the owner is the creator). A Manager attempting any Manager-management action gets `403 forbidden`, and an attempt to elevate their own or another user's role is rejected and audit-logged. Invites for role=manager can only be created by the Owner; invites for role=attendant by Owner or Manager. A Manager can never modify or remove another Manager or the Owner.
Note 1: the Task Plan fixes only "attendants cannot see cost/margin or delete". The attendant limits on stock-in, adjustments and count submission are my earlier proposal (stock-in requires a cost, which attendants must not see) and were not contradicted in your review; tell me if attendants should do any of these.
Note 2: price override at sale time by attendants: allowed and recorded (D-005).
Tests: see TEST_STRATEGY "Role matrix" (full route x role matrix plus manager-management cases).

### D-013 Data retention, deletion and append-only events — **Open, unresolved, explicit approval required (rev. 2)**

Per your instruction: **no automatic hard deletion of stock events, no assumed 30-day (or any) retention period, and no purge job will be implemented.** The earlier 30-day-grace/hard-purge proposal is withdrawn as a proposal and recorded here only as one option.
What stays decided regardless: stock events are immutable and the app role has no DELETE/UPDATE/TRUNCATE on them (trigger-enforced); corrections are compensating events.
What is **not** decided and therefore not built: whether/when a business's events may be erased; erasure vs retention duty under NDPA/GDPR; staff-removal behaviour (anonymize vs keep identity); backup retention window; who may request account deletion (not assumed Owner-only, see D-012); whether deletion is soft (disable) or hard.
What can be built without that policy (BE-21): TLS, encryption at rest configuration, daily backups with a tested restore, and **data export** (completeness-tested). Staff removal in P0 = deactivate the user (cannot log in, tokens revoked), keeping the row so history remains attributable; this is reversible and destroys nothing.
Options to choose from later: (a) disable-only, no erasure; (b) anonymize personal fields, keep events; (c) full purge after a grace period you set; combined with a backup-retention period you set. Needed before: any `DELETE /account` or erasure feature. Impact if deferred: BE-21 ships without erasure; this must be resolved before pilot with real shops' personal data if counsel says erasure on request is required.

### D-014 Business timezone — Proposed

`business.timezone` (IANA), chosen at onboarding with default derived from currency (NGN -> `Africa/Lagos`, GHS -> `Africa/Accra`, GBP -> `Europe/London`, USD -> prompt, EUR -> prompt). Drives alert dedupe day, "3 days to expiry", weekly summary boundaries.

### D-015 Deleted products = archive (tombstone) — Proposed

Hard delete forbidden once a product has events. "Delete" (owner or manager; never attendant, D-012) sets `archived_at`. Offline events for an archived product are **accepted and applied** (the sale physically happened), flagged `product_archived` for review, product stays resolvable by id forever. Archived products hidden from default lists and sync-pull marks them with a tombstone (`archived: true`) so devices stop offering them. A product with no events may be hard-deleted.

### D-016 Photos / storage — Assumed (non-blocking until BE-07 photo upload)

Storage port with S3-compatible adapter (works for AWS S3, Cloudflare R2, DO Spaces, MinIO in dev). Direct-to-storage presigned upload; server validates type (JPEG/PNG/WebP), size cap (e.g. 2 MB, client compresses), and stores key only. **Need provider before staging.**

### D-017 Push delivery — Assumed (non-blocking until BE-18)

Plan says "web push (FCM)". Standards Web Push with VAPID keys works on Android Chrome without Firebase; FCM adds a Firebase project dependency. Default: **standard Web Push (VAPID)** behind a `PushPort`. If you want FCM, only the adapter changes. Need VAPID key/Firebase project owner and where secrets live.

### D-018 Hosting / CI / backups — **Open (blocks only the auto-deploy half of BE-01, and BE-21 backup config)**

Need: where staging/prod run (container host + managed Postgres with PITR + object storage), which CI (GitHub Actions assumed), Sentry org, and alert destination (Slack vs WhatsApp). Proposal for backups: provider-managed daily snapshot + PITR where available, 30-day retention, quarterly documented restore drill.

### D-019 Timeline / pilot size — Assumed

No engineering impact. Flagged for product (C-1).

## Foundation decisions (Prompt 2, rev. 3)

- **D-020 Toolchain.** TypeScript 6.0.3 (NestJS swagger and typescript-eslint do not yet support TS 7), NestJS 12.6.3 (ESM) on Fastify 5, Node >= 22.18 (CI/Docker on 24; raised to >= 24.7 by D-031), pnpm 9.15.9, Vitest 5 with SWC for decorator metadata, zod for env validation, class-validator for request DTOs. Versions pinned exactly. `openapi-typescript` declares a TS `^5.x` peer; it runs correctly on 6.0.3 (client check passes), so the warning is accepted.
- **D-021 DB types are hand-maintained**, not generated with `kysely-codegen` as the D-010 text suggested (avoids a tool that needs a live database in CI). `schema-drift.test.ts` fails CI if a column or its nullability differs from `information_schema`. Revisit if the schema grows large.
- **D-022 Runtime role may read `schema_migrations`** (SELECT only). I first revoked everything; the readiness test showed readiness could then never be green. Checksums and names are not sensitive.
- **D-023 Readiness (`GET /ready`)** is 200 only if the database answers within `READINESS_TIMEOUT_MS`, the applied migrations equal the files in the build (names and checksums), and (staging/production) the role is not superuser/BYPASSRLS. Liveness (`/health`) never touches the database. Bodies carry check names only.
- **D-024 No Swagger UI.** The spec is served as JSON only; adding UI needs `@fastify/static` and a CSP exception. Reconsider if the team wants it.
- **D-025 `app_user` identity columns were provisional** until D-011 was answered (now approved; migration 0003 finalised them) (email, phone, global uniqueness, password hash required). Any change is a new migration before real accounts exist.
- **D-026 TRUNCATE on `stock_event`.** Plain TRUNCATE is stopped by the foreign keys that reference the table (SQLSTATE 0A000); `TRUNCATE ... CASCADE` is stopped by the append-only trigger (AF001); the runtime role has no TRUNCATE privilege. All three are tested. Migration down-files may drop the table.
- **D-027 Migration tooling.** Own small runner (checksums, advisory lock, per-migration transaction, up/down, status) rather than a dependency. Rollback is refused in staging/production. The runner never creates roles.
- **D-028 CI** is GitHub Actions (`.github/workflows/ci.yml`), validated with `actionlint`, **not executed on GitHub from here**. It has no deploy step because hosting (D-018) is unanswered.
- **D-029 Schema extras beyond the Task Plan list** (additive and low cost): `currency` reference table, `category`, `device`, `sync_state`, `reorder_level`, `default_price_minor`, `reverses_event_id`. Not created: `location`, `refresh_token`, `invite`, `alert`, `push_subscription`, `conflict_flag`, projection tables, audit table (each arrives with its feature).

## Identity and access decisions (Prompt 3, rev. 4)

- **D-030 Brute-force protection is in process memory.** Sign-in is limited per account identifier (default 5 failures) and per client IP (default 30 attempts) inside a sliding window (default 15 min), answered with `429 rate_limited`. A successful sign-in clears the account counter. Limits: counts live in one API instance, so with N instances the effective limit is N times higher, and a restart resets them. Acceptable for a single-instance pilot. **Open:** move to PostgreSQL or Redis before running more than one instance. **Correction made in the Prompt 3 review:** an earlier version of this entry said there is no account lock-out. That was wrong. After the failure limit the account IS locked temporarily, even for the correct password, until the window passes (an integration test asserts this). An attacker who knows an email address can therefore keep that account locked out. See D-040.
- **D-031 Node >= 24.7.** Argon2id uses the built-in `crypto.argon2` (no native dependency to compile or audit), which exists from Node 24.7. `engines`, `.nvmrc`, README and the Docker image say 24. CI already ran Node 24.
- **D-032 Tokens.** Access token: HS256 JWT via `jose` (15 min, issuer and audience pinned, `alg` pinned, no `none`, zero clock tolerance). It carries **no role**: the guard reads role, user status and session state from PostgreSQL on every request, so demotion, deactivation and logout apply at once. Refresh token: opaque, single-use, rotated on every use, only its SHA-256 stored, with an absolute session lifetime (default 90 days) so rotation cannot extend a session forever. Presenting a spent refresh token revokes the whole session and writes `session.refresh_reuse_detected`. **Open:** a strict single-use rule means a client that loses the response to a refresh call is signed out; there is no grace window for that. Tell me if you want one.
- **D-033 One-time codes.** Refresh tokens (`rt.`), staff invites (`inv.`) and reset codes (`rst.`) share one format, `<prefix>.<businessId>.<256-bit secret>`. The business id is public (it is also in the access token) so the server can open the right tenant transaction before it can read the hashed row; no cross-tenant lookup exists. Invites expire (default 72 h), are single-use under a row lock (two simultaneous redemptions: exactly one wins), can be revoked, and an invite's role can only be manager or attendant (a table constraint, so no code path can mint an owner). Reset codes expire (default 24 h); using one spends every open code for that user and revokes all that user's sessions.
- **D-034 SECURITY DEFINER login lookup.** Login must find a user before any business is known, but row-level security hides every user until a business is selected. `login_identity(identifier, business_id, user_id)` is a trigger-maintained projection of `app_user` (email, or phone when no email). It has RLS enabled with no policy, and the runtime role has **no privilege** on it. The only way in is `auth_resolve_login(text)`: SECURITY DEFINER, `search_path = pg_catalog, pg_temp`, returns only `(business_id, user_id)`, EXECUTE revoked from PUBLIC and granted to the runtime role only. It reveals nothing a caller could not already learn by trying to log in, and the password check still follows. It is tested with a **non-superuser, non-BYPASSRLS schema owner**, because a superuser owner would hide a broken definition. The same test run also showed migrations 0001 and 0002 apply cleanly under an ordinary owner.
- **D-035 Owner password reset is manual in the pilot.** Staff reset: an owner or manager issues a one-time reset code for an attendant (owner only for a manager) and shares it by hand. Signed-in users can change their own password. An owner who forgets their password has no self-service path until an email provider is chosen. **No tool, script or runbook exists for the manual reset**: someone with database-owner access would have to write SQL by hand (see D-040). **Open decision for you:** pick an email provider, or accept manual reset for the pilot.
- **D-036 Role changes through the staff API.** Implemented exactly as D-012 states, with these corner cases fixed by tests: nobody changes their own role or deactivates themselves; a manager or owner may correct their own display name; the owner row is immutable through the API; a refused self-deactivation is an ordinary refusal and is not logged as a privilege escalation (a unit test caught it being logged as one, and the policy was reordered). Denied escalation attempts are written to `audit_log` as `privilege_escalation_denied`.
- **D-037 Audit log.** `audit_log` is tenant-scoped, append-only (trigger AF001, runtime role has no UPDATE/DELETE/TRUNCATE) and records business registration, invite created/revoked/accepted, staff updates, reset codes issued, password changes and resets, refresh reuse and denied escalations. It never stores passwords, codes or hashes. It has no retention or deletion rule, pending D-013.
- **D-038 Password policy.** 10 to 128 characters (counted as code points), NFKC-normalised before hashing, rejects a short list of very common passwords, single repeated characters, and passwords containing the account's own email, phone or name. No composition rules (they do not improve security). Argon2id parameters are configurable; staging and production refuse anything under 19 MiB and 2 passes. Hashes are upgraded at the next successful login if the stored parameters are weaker (the decision function is unit-tested; the end-to-end upgrade is not yet). Verifying a stored hash refuses parameters above hard limits (1 GiB, 20 passes, 16 lanes) so a corrupted row cannot exhaust the server. Unknown accounts still spend the same hashing time (timing does not reveal whether an account exists).
- **D-039 Registration is open.** Anyone can create a business (D-011: owner signs up with email and password). Abuse is limited only by the per-IP limiter (D-030). A CAPTCHA or email verification is not built.

## Prompt 3 review: decision status register (rev. 5)

Nothing below was resolved by me. "Implemented" means code exists and is tested; it does not mean you approved it. D-013 and D-018 stay **Open** until you explicitly approve them.

| ID                                | Decision                                                                                                                                                            | Your approval                                                                                                                   | Implementation status                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| D-011                             | Login identity, invites, reset                                                                                                                                      | **Approved** with the defaults (message: "D-011 is approved ... using the approved defaults")                                   | Implemented, except owner email reset (below)                                      |
| D-012                             | Owner/Manager/Attendant permissions                                                                                                                                 | **Approved with corrections**                                                                                                   | Implemented as a permission table; note 1 (attendant limits) still unconfirmed     |
| D-012 note 1                      | Attendants may NOT stock-in, adjust or submit counts                                                                                                                | **Not confirmed** (my earlier proposal)                                                                                         | Implemented as proposed (one line changes it); no stock routes exist yet           |
| D-013                             | Data erasure and retention                                                                                                                                          | **Open**                                                                                                                        | Nothing built: no deletion, no purge, no retention rule; audit log has none either |
| D-018                             | Hosting, secrets store, backups, deploy                                                                                                                             | **Open**                                                                                                                        | Nothing built; no deploy step in CI                                                |
| D-035                             | Owner password reset by email                                                                                                                                       | **Open: needs an email provider or your decision to stay manual**                                                               | **Not implemented.** Manual only, with no tool or runbook                          |
| D-030                             | In-memory rate limiting                                                                                                                                             | **Not yet approved**                                                                                                            | Implemented, single-instance only                                                  |
| D-032                             | Strict single-use refresh, no grace window                                                                                                                          | **Not yet approved**                                                                                                            | Implemented                                                                        |
| D-039                             | Open registration                                                                                                                                                   | **Not yet approved** (D-011 says the owner signs up, not whether it is open or invite-only)                                     | Implemented, IP-limited only                                                       |
| D-031                             | Node >= 24.7                                                                                                                                                        | **Not yet approved**                                                                                                            | Implemented (engines, README, CI already on 24)                                    |
| D-033, D-034, D-036, D-037, D-038 | One-time code format, SECURITY DEFINER lookup, staff-policy corner cases, audit log, password policy                                                                | **Not yet approved**; they are my design choices inside D-011/D-012                                                             | Implemented and tested                                                             |
| Defaults                          | Access token 15 min, refresh 30 days, session 90 days, invite 72 h, reset code 24 h, 5 failures per account and 30 per IP per 15 min, password 10 to 128 characters | **Not yet approved** (the 15-minute access token is in D-011; the rest are my values, all configurable by environment variable) | Implemented                                                                        |
| Ownership transfer                | Changing who the Owner is                                                                                                                                           | **Not decided** (D-012 table says Owner only, but also says out of P0 scope)                                                    | Not implemented; the owner row is immutable through the API                        |

## D-040 Security implications of open registration, in-memory rate limiting and manual resets

Recorded so you can decide knowingly. None of these has been mitigated beyond what is stated.

**Open registration (D-039).** Anyone who can reach the API can create a business.

- Abuse: unlimited spam businesses and rows, limited only by the per-IP limit (30 requests per 15 minutes per address by default). There is no CAPTCHA, no email verification, and no cleanup of abandoned businesses.
- **Account enumeration:** registering an email that already exists returns `409 conflict` with the message "An account with this email address already exists." Anyone can use registration to find out whether an email is registered. Login does not leak this (unknown account and wrong password give the same answer), but registration does.
- **Email squatting:** because emails are not verified, someone can register another person's email address as an owner account. The real person then cannot register with it. Nothing else is gained (there is no email-based reset), but it is a nuisance and a reputational risk.
- Options for you: keep open; invite-only for pilot businesses; email verification (needs the email provider); CAPTCHA.

**In-memory rate limiting (D-030).**

- Counts live in one API process. Several instances multiply the limits by the instance count; a restart clears every count. Safe only for a single instance.
- **Temporary account lock-out as a denial of service:** five wrong passwords for an email lock that account for 15 minutes, even for the correct password. An attacker who knows an owner's email can keep them locked out by repeating this from any address, because the per-account counter does not depend on the attacker's IP. This protects against password guessing but lets a third party block a known account.
- Memory is capped at 50,000 tracked keys, oldest dropped first. A large flood of distinct identifiers could push a victim's failure count out of memory and reset their throttle; that needs many requests and is bounded by the per-IP limit for a single source.
- **Per-IP limits depend on `TRUST_PROXY`.** Behind a reverse proxy with `TRUST_PROXY=false`, every user appears to share the proxy's address, so 30 failed sign-ins in the window from anyone can lock everyone out of login. With `TRUST_PROXY=true` and no trusted proxy in front, a client can forge the forwarded address and bypass the per-IP limit. This must be set correctly at deploy time (D-018).
- Options for you: accept for a single-instance pilot; move counters to PostgreSQL or Redis; add progressive delays instead of a hard lock; add a separate per-IP-and-account key.

**Manual password resets (D-035).**

- There is no owner self-service reset. A forgotten owner password needs someone with database-owner access to write SQL by hand. No script or runbook exists, and a hand-written change is **not audited** by the application, so it depends on the operator's discipline.
- The support route itself is a social-engineering target: whoever can persuade the operator can take over a business. A verification procedure for "is this really the owner" is not defined.
- If no operator is available, a locked-out owner is locked out.
- Staff reset codes are bearer secrets that an owner or manager passes on by hand (for example over WhatsApp). Anyone who sees the code within its 24-hour life can set that person's password and sign in as them. A code works once, spending it ends the person's other sessions, and issuing it is written to the audit log.
- By D-012 a Manager can reset an Attendant's password, which means taking over that attendant's login. That is intended, and it is audited.
- Options for you: choose an email provider; or accept manual resets for the pilot and let me write a documented, audited operator command for it (not built, because you have not decided).
