# Backend Architecture (proposal)

Status: **Proposed, pending decision gate.** Date: 2026-12-03. Greenfield: the repository contains only `README.md` and `docs/products/*.docx`.

## 1. Repository baseline (inspected 2026-12-03)

| Item                                                         | Finding                                                                                                               |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Git                                                          | branch `main`, single commit `896dd52 Initial commit`; untracked: `.idea/`, `docs/`                                   |
| Code / package.json / lockfile                               | none                                                                                                                  |
| NestJS / ORM / migrations / tests / CI / Docker / env config | none exist                                                                                                            |
| Local tooling                                                | Node v26.13.0, npm 11.20.0, pnpm 9.15.9, Docker 29.9.2, git 2.47; **no local `psql`** (Postgres will run in Docker)   |
| OS                                                           | Windows 11; CI will be Linux, so scripts must avoid shell-isms and line-ending traps (`.gitattributes` with `eol=lf`) |

Nothing to preserve. Choices below are therefore mine to justify. Not yet verified: current NestJS major version and which Node release is LTS today. I will check both against the live docs at scaffold time and pin them in `.nvmrc`, `engines`, Dockerfile and CI. I won't assume.

## 2. Style: modular monolith

One NestJS app, one Postgres, one deployable, plus a second entrypoint (same codebase) for cron/worker jobs (alerts, projection replay). No microservices: 34 backend days, a 3-to-10-shop pilot, one database transaction boundary needed across ingest, projection and FEFO.

Stack: pnpm, TypeScript `strict`, NestJS + Fastify adapter (NestJS/Node versions verified at scaffold), PostgreSQL 16+, **Kysely + hand-written SQL migrations (approved, D-010)**: numbered up/down `.sql` files, explicit runner, never run at app boot, generated DB types checked in CI. Still proposed: `class-validator`/Zod at the edge, `@nestjs/swagger` for OpenAPI, Jest + Supertest + Testcontainers (or docker-compose Postgres on a non-default port), `pino` logs, Sentry.

## 3. Modules and dependency direction

```
            +------------------- api layer (controllers, DTOs, guards) ---------------------+
            |                                                                                |
  auth <--- tenancy <--- catalogue <--- units <--- inventory <--- sync                       |
                              ^                        ^   ^                                 |
                           media                  counts   alerts, reports (read side)       |
                                                                                             |
  platform (config, db, logging, health, errors, clock, id) -- imported by all, imports none |
  compliance (export/delete) -- reads every module's tables through each module's exported query port
```

Rules (enforced with an `eslint-plugin-boundaries` / `dependency-cruiser` check in CI):

1. `platform` imports no business module.
2. Arrows point toward the core: `inventory` never imports `sync`, `alerts`, `reports` or `counts`. `sync` is a transport that **calls** `inventory` through its public service.
3. A module exposes only its `index.ts` (services/ports). No importing another module's repositories or tables.
4. `reports` and `alerts` are read-side: SQL over the projection/allocation tables, never writing events.
5. `counts` produces events via `inventory` (adjustments), it never mutates stock tables.
6. Every repository method takes a `TenantContext {businessId, userId, role}`; there is no repository method without it.

### Module responsibilities

| Module     | Owns                                                                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| platform   | config (validated env), DB pool + transaction helper, request-id/logging, error envelope `{code,message,details}`, clock + UUID ports (testable), health |
| auth       | credentials, JWT access + rotating refresh tokens (hashed, reuse detection), device registration, guards                                                 |
| tenancy    | business (currency, timezone), staff, invites, roles                                                                                                     |
| catalogue  | product, category, optional SKU/barcode, seeded global catalogue, bulk add                                                                               |
| units      | base + selling units, factors, conversion (pure domain functions, no I/O)                                                                                |
| media      | photo upload behind a storage port (S3-compatible adapter, local FS adapter for dev/test)                                                                |
| inventory  | event types + validation, append-only store, projection, batches, FEFO allocator, conflict flags, replay                                                 |
| sync       | `/sync/events` (idempotent ingest), cursor, `/sync/pull`, device bookkeeping                                                                             |
| counts     | count sessions and variance read model                                                                                                                   |
| alerts     | rules, dedupe, push port (adapter), cron entry                                                                                                           |
| reports    | read queries, CSV                                                                                                                                        |
| compliance | export, delete/erase, audit log                                                                                                                          |
| suppliers  | P0: only `supplier(id, business_id, name)`, create + list, optional `supplier_id` on `stock_in` (D-007). Everything else is BE-25                        |

**No location concept in P0** (D-009): no table, no columns, no endpoints. All stock reads/writes go through the `inventory` module so BE-27 can add `location_id` in one place by migration (with a migration-scoped, reviewed append-only-trigger exemption for the backfill).

## 4. Core design

### 4.1 Event store (append-only)

`stock_event`: `id` (server uuid), `business_id`, `client_event_id` (uuid), `device_id`, `user_id` (from token, never body), `type`, `payload jsonb` (validated per type, versioned `schema_version`), `occurred_at` (client, untrusted), `received_at` (server), `seq bigint` (server canonical order per business). `UNIQUE (business_id, client_event_id)`. A DB trigger rejects UPDATE/DELETE. Corrections are new compensating events, never edits.

Event types P0: `product_*` is **not** an event (catalogue is CRUD + change feed); stock events: `stock_in`, `sale`, `adjustment`, `spoilage`, `count_started`, `count_line`, `count_submitted`. Reserved for P1 without schema change: `transfer_out/in`, `recipe_sale`.

### 4.2 Ingest (BE-10)

One transaction per request batch (max N events, size-limited): lock the business's `sync_state` row (`SELECT ... FOR UPDATE`) -> for each event: validate, tenant/role-check, `INSERT ... ON CONFLICT (business_id, client_event_id) DO NOTHING`, assign `seq = next_seq++`, apply projection, FEFO and conflict flags -> commit. Response is **per-event** status: `accepted | duplicate | rejected(code) | accepted_flagged(flag)`. Rejected events (invalid shape, wrong tenant, forbidden role) are not stored; valid-but-inconsistent events (negative stock, archived product) are stored and flagged. A retry of the same batch is a no-op returning the original per-event results. Per-business serialization costs throughput but pilot shops are tiny and it makes `seq`, the cursor and FEFO trivially correct (D-003).

### 4.3 Projection and FEFO (BE-11, BE-16)

Tables derived solely from events in `seq` order: `batch_balance` (per batch remaining base qty), `stock_level` (per product), `batch_allocation` (sale/spoilage event line -> batch, qty, cost minor). A `sale` event states product, unit, quantity, price; the **server** allocates to batches earliest-expiry first (null expiry last, then oldest received, then batch id as final tie-break), so allocation is deterministic and reproducible. Replay job truncates and rebuilds the three derived tables in one transaction from `stock_event` and must produce byte-identical results (tested, and runnable as a nightly consistency check in staging). Quantity beyond available batches creates an `unbatched` allocation (cost unknown -> flagged) rather than failing.

**As built (D-060, D-061):** nothing is stored. Stock, batches, FEFO allocations and count variance are recomputed from the event log on read, in `(occurred_at, id)` order. `GET /stock/:productId/movements` and `GET /stock/counts/:sessionId/variance` expose each event's server-computed effect. Projection arithmetic rounds half-up at six places (D-062, confirmed 2026-12-07). **Expired stock (D-063, D-064):** `stock_event` keeps the device `occurred_at` and the server `received_at` (never client-supplied). A sale dated more than 24 h before receipt is judged for expiry at `received_at`, otherwise at `occurred_at`. A sale never takes an expired batch (expired at the sale's `occurred_at` in the business time zone) unless the server-written, append-only `expired_stock_approval` row for that batch exists; the approvals are an input of the replay, so allocation stays a pure function of the event log plus approvals. The movements read is role-shaped (full for Owner and Manager, restricted for an Attendant) and variance is Owner and Manager only.

The log and its replay are cached per business and extended with newer events only (D-081, `event-cache.ts`); writers still replay the whole history, so cost grows with it. Purchase-order references and status moves are enforced in the service (D-082). Database TLS is built in one place (`platform/database/ssl.ts`, D-083).

### 4.4 Units, quantity, money (D-004, D-005)

Units are **per product**: a `unit` row is `(product_id, label, factor)`. There is no global unit table and no cross-product or weight-volume conversion; "cup" of one product has no relation to "cup" of another. Units referenced by events are never edited in place (a change is a new unit row, the old one is deactivated). Quantities: Postgres `numeric(20,6)` in the product **base unit**; API transports quantities and factors as decimal **strings**, never JSON floats. Server computes `base_qty = qty x factor` at ingest, rounds half-up to 6 dp, and **stores the converted base quantity and the factor used on the event**, so later unit edits never change history and replay needs no unit table. Money: `bigint` minor units + the business currency (all five supported currencies are 2-decimal; a currency table with exponent keeps this explicit). Batch cost is stored as total minor units paid for the received base quantity; consumed cost = `round_half_up(total_cost x consumed_qty / received_qty)` computed in SQL `numeric`, and the draw that empties a batch takes the exact remainder so a batch's costs always sum to its total. No floats anywhere in money paths (lint rule + tests).

### 4.5 Sync pull (BE-12)

Cursor = `seq`-style monotonic `change_seq` per business, allocated under the same business lock as ingest (and for catalogue/unit writes), which removes the classic "lower sequence commits later and is skipped" bug. Pull returns pages (`limit`, `next_cursor`, `has_more`), compressed, role-filtered (attendant payload has no cost fields). A fresh device bootstraps from a snapshot at a cursor, then deltas.

### 4.6 Tenancy and authorization

`business_id` is on every business-owned row and comes only from the verified token. Defence in depth: Postgres Row-Level Security keyed on `SET LOCAL app.business_id` per transaction, with the app role not owning tables and not `BYPASSRLS`. Role permissions follow D-012 and are declared once (policy table) and checked by one guard. Owner and Manager share one capability set; a single extra capability, `manage_managers`, belongs only to Owner. Staff-management service enforces target-based rules (a Manager can act on attendants only; nobody can modify the Owner through the API; role elevation attempts are rejected and audit-logged); response shaping for attendants is done by explicit per-role serializers (allow-list, not deny-list), asserted by a test that walks every route.

### 4.7 Conflicts (BE-13)

Principle from the Task Plan: **flag, never overwrite**. Approved invariants (D-002/D-006): offline sales are preserved (never rejected for stock, archived product or clock reasons), a duplicate event is never applied twice (same id + same payload = `duplicate`; same id + different payload = `idempotency_conflict`, original untouched and audit-visible), and every inconsistency becomes a flag, never an edit. Flags are rows in `conflict_flag` (type, event ids, status, resolution event id); resolution is a compensating event.

### 4.8 Cross-cutting

Errors: one envelope, stable `code`. Validation whitelist + forbid unknown fields. Rate limiting on auth. Helmet-equivalent headers, CORS allow-list. Secrets via env only; `.env.example` committed, real `.env` ignored. Structured JSON logs without PII/tokens. Migrations run as an explicit deploy step, never on app boot. Stock events are never deleted or updated by any code path, and no retention/purge job exists (D-013 unresolved). Graceful shutdown. Jobs use Postgres advisory locks so multiple replicas don't double-fire.

## 5. Deployment shape

Docker image (multi-stage, non-root), `docker-compose` for local Postgres, CI (lint, type-check, unit, integration with real Postgres, migration test, OpenAPI drift, build, image build), deploy-to-staging on push to `main` **once hosting is chosen (G8)**. Hosting, managed Postgres with PITR, object storage, push provider and Sentry project are external decisions.

## 6. Implemented foundation (Prompt 2, rev. 3)

Only `platform` and `health` exist so far. Business modules (`auth`, `tenancy`, `catalogue`, ...) are added to `AppModule` in later phases and must not be imported by `platform`.

### Layout

```
src/main.ts, bootstrap.ts, app.module.ts     entrypoint, app factory (also used by tests and OpenAPI generation)
src/platform/config      zod-validated environment (env.schema.ts); never echoes values
src/platform/logging     pino JSON logs, redaction, correlation id via AsyncLocalStorage
src/platform/http        error contract (errors.ts), global filter, validation pipe, request id, OpenAPI
src/platform/database    Kysely wrapper (Database.withBusiness), migrator, hand-maintained table types
src/platform/health      GET /health (liveness), GET /ready (readiness)
migrations/              NNNN_name.up.sql / .down.sql   (source of truth for the schema)
scripts/                 migrate, generate-openapi, generate-client
clients/typescript/      generated schema.d.ts + typed openapi-fetch wrapper
```

Scripts run from compiled `dist/` because Nest DI needs decorator metadata, which plain TypeScript runners do not emit.

### Environments

`APP_ENV` is `development | test | staging | production` (separate from `NODE_ENV`). Cross-checks fail startup (variable names only are printed, never values): test requires a database named `*test*`; development requires a local database host; staging/production require `DATABASE_SSL=verify-full` (certificate and host name checked) and no `ssl*` parameter in the database URL however it is encoded (D-083), forbid `*` CORS and debug/trace logging, and forbid a database named `test`. `ENABLE_API_DOCS` defaults on outside staging/production. Migrations use `MIGRATION_DATABASE_URL` (owner role) and the app uses `DATABASE_URL` (runtime role).

### Database access and tenancy

`Database.withBusiness(businessId, fn)` is the only data path: a transaction that runs `set_config('app.business_id', id, true)` first, which activates row-level security. There is no un-scoped query helper for business data (`queryOperational` exists only for readiness checks on non-tenant tables). All tenant tables have `ENABLE` + `FORCE ROW LEVEL SECURITY` with policy `business_id = app_current_business()`. The runtime role must not be superuser/BYPASSRLS; readiness reports `databaseRole: unsafe` and, in staging/production, refuses traffic. Migrations create no roles; `grantRuntimeRole` (run after `db:migrate` when `APP_DB_ROLE` is set) gives: read/write on tables, **insert/select only** on `stock_event`, **read-only** on `currency` and `schema_migrations`.

The login lookup that BE-04 needed is implemented as a narrowly scoped `SECURITY DEFINER` function (section 7); the policies were not weakened.

### Schema (migrations 0001, 0002)

`currency` (5 launch currencies, exponent 2), `business` (name, currency, IANA timezone), `app_user` (role owner/manager/attendant, exactly one owner per business, email/phone provisional pending D-011), `device`, `category`, `product`, `unit` (per-product factor), `supplier` (minimal), `sync_state`, `stock_event` (append-only), `batch`, `count_session`, `count_line`, and `device_discard_record` (items of thrown-away changes, kept 90 days, D-079). Parents expose `UNIQUE (business_id, id)` and children use composite foreign keys, so cross-tenant references are rejected by the database. `batch` must point at a `stock_in` event for the same product and use the business currency. Business currency cannot change once events or batches exist. `schema_migrations` records a checksum per applied file.

### Money, quantities, time

- Money: `bigint` minor units next to a currency code; the driver returns bigint and numeric as **strings**, so no JS float or unsafe integer is involved. No float/double/money column exists (tested). `parseFloat` is lint-banned.
- Quantities and factors: `numeric(20,6)` in the product base unit.
- Instants: `timestamptz`, stored and returned in UTC (`Date`). The session timezone cannot shift stored values.
- Expiry: `batch.expiry_date` is a calendar `date` with no zone, returned as `"YYYY-MM-DD"`. It is interpreted in `business.timezone`: usable through the whole local day of that date, expired from 00:00 local on the next day. "Daily" logic (alert de-dup, weekly summary, near-expiry) also uses the business timezone. Tested with a +14h session zone.

### HTTP contract

Every error: `{ code, message, requestId, details? }` with codes in `ERROR_CODES` (`errors.ts`, mirrored in OpenAPI). Messages are fixed plain English; stack traces, SQL, constraint and table names are never returned (tested). PostgreSQL SQLSTATEs map to `conflict`, `invalid_reference`, `constraint_violation`, `immutable_record` (our `AF001` trigger error) and `service_unavailable`. Validation: whitelist, unknown fields rejected (mass-assignment guard), no implicit type coercion, details carry field + rule, never the submitted value. `x-request-id` is accepted only if it matches `[A-Za-z0-9._-]{8,128}`, otherwise a UUID is generated; it is returned in the header and error body and attached to every log line of the request. Request logs record method, path (no query string), status and duration. Authorization headers, cookies, passwords and tokens are redacted.

### OpenAPI and client

`openapi/openapi.json` is generated from the app definition, key-sorted and LF-terminated, so output is byte-reproducible. The spec is served at `/openapi.json` when docs are enabled (no Swagger UI, which would need an extra dependency). `clients/typescript/schema.d.ts` is generated by `openapi-typescript` (alphabetized, formatted by Prettier); `pnpm client:check` and CI fail if either file is stale.

## 7. Identity and access (Prompt 3, rev. 4; registration and operator access rev. 6)

### Modules

- `src/modules/auth`: passwords (Argon2id), access tokens, sessions and refresh rotation, one-time codes, audit writer, sign-in rate limiting, the RBAC permission table and staff policy, the global `AccessGuard`, the cost-redaction interceptor, and `/auth/login|refresh|logout|change-password|reset-password`.
- `src/modules/tenancy`: business onboarding (`/auth/register`), invites (`/staff/invites`, `/auth/accept-invite`), staff management (`/staff`, `/staff/:id`, `/staff/:id/reset-code`) and `/me`.
- `src/platform` gained an injectable clock (`CLOCK`; tests drive time with a fake), the `@Public()` marker, and an `@ApiErrors()` decorator that documents error statuses in OpenAPI.

### Request pipeline

1. A global **default-deny** `AccessGuard`: a route with no `@Public()`, `@Authenticated()` or `@RequirePermission()` is refused with 401. Forgetting a decorator fails closed.
2. For protected routes it verifies the bearer token, then loads the user, status and session from PostgreSQL (`SessionService.authenticate`) and rejects a deactivated user, a revoked or expired session, or an unknown user. The role comes from this lookup, never from the token.
3. It checks the route's permission with `can(role, permission)` against one table in code (`rbac/permissions.ts`). Owner and Manager are identical except `staff.manage_managers`; an Attendant has only `sale.record`, `stock.spoilage`, `count.enter`. A test lists every permission for every role.
4. Handlers then apply the pure staff policy (`rbac/staff-policy.ts`) for who may manage whom.
5. `CostRedactionInterceptor` removes cost, margin and value fields from any response to a role without `cost.view`, at any depth, as a safety net. A new cost-bearing field name must be added to `COST_FIELD_NAMES`.

A route x role matrix test discovers every route from Nest's module container, so adding a route without declaring access fails the test.

### Tenant data path

Every authenticated data access runs inside `Database.withBusiness(businessId, ...)`. The only un-scoped database calls are the login lookup (`auth_resolve_login`) and readiness. Tables `auth_session`, `refresh_token`, `invite`, `password_reset` and `audit_log` have forced RLS and composite tenant foreign keys (a session cannot point at another business's device or user).

### SECURITY DEFINER login lookup

See D-034. Summary: `login_identity` (trigger-maintained, no runtime privileges) plus `auth_resolve_login(text)` returning only `(business_id, user_id)`. After resolving, the server opens the tenant transaction for that business and reads the user normally under RLS.

### Migration 0003

Adds `app_user_owner_has_email`, `login_identity` and its trigger (with backfill), `auth_resolve_login`, the five tables above, an invite-role constraint trigger (no owner invites, an accepted invite must match the created user's role) and the append-only audit trigger. The down migration reverses all of it.

### Multi-tenant model (D-041)

Many independent businesses; each has exactly one Owner (unique index, created in the same transaction as the business) and any number of Managers and Attendants. Isolation is enforced twice: PostgreSQL (forced row-level security and composite tenant keys) and the backend (every request runs in one business's transaction). The permission model and its table are in `PERMISSIONS_MATRIX.md`; a unit test keeps that page equal to the code.

### Registration is open; codes are optional (D-073, amends D-039 and D-042)

`POST /auth/register` does **not** need a `registrationCode`: anyone can create a business, limited only by the per-address sign-up rate limit. A code that is given is still checked against its email address and spent, inside the sign-up transaction with one atomic UPDATE, so codes already issued keep working and cannot be used twice. The table `registration_invite` is global (it exists before any business) and holds hashes only; the runtime role has column-level grants to read a code's state and mark it used, and nothing else. **Registration codes are therefore not access control.** Restoring invite-only sign-up would be a new decision.

### Operator commands and identity (D-043, D-045)

`src/operator/commands.ts` (logic, tested with a fake clock), `src/operator/keys.ts` (Ed25519 keys, encrypted key files, signing, canonical JSON) and `scripts/operator.ts` (CLI). Operators are **individuals with their own signing keys**; the database stores public keys only (`operator_account`). The shared schema-owner credential gives a connection and no identity. Every command is authenticated (proof of possession of the registered key), runs in one transaction with its audit rows, needs a reason, and stores a signed copy of the action in the append-only `operator_audit`.

Owner recovery is two commands by two different operators: `request` (records who, which Owner, which verification channel; issues nothing) and `approve` (a different operator; re-checks everything, then issues the one-time code). The database enforces the rule: a CHECK and trigger refuse an approval by the requester or by an inactive operator, requests cannot change after signing, and a trigger on `password_reset` refuses an operator-issued code without an approved request. The Owner then uses the normal `/auth/reset-password` flow, so no operator sees the password. `operator audit-verify` re-checks every signature. Procedure and limits: `OPERATOR_RUNBOOK.md`.

### Sign-in throttling (D-030, D-044)

`RateLimitService`: progressive per-account-and-address delays (30 s doubling, capped at the 15-minute window), an account-wide limit that slows only unfamiliar addresses, and a per-address cap. In process memory: **one API instance only; Redis or PostgreSQL-backed limiting is required before scaling out.**

### Migration 0004

Adds `registration_invite`, `operator_audit` (append-only trigger, RLS on with no policy, runtime privileges revoked) and makes `password_reset.created_by` optional with an `issued_by_operator` flag (a check keeps the two consistent). The down migration reverses it.

### Migration 0006

Adds `operator_account` (public keys; never edited, deleted or re-enabled), `operator_request` (two-person requests with their signatures and decision), identity and signature columns on `operator_audit`, `password_reset.operator_request_id` with the approval trigger, and makes `registration_invite.bound_email` and the issuing operator mandatory (constraints `NOT VALID` so legacy history stays; open unbound codes and single-operator reset codes are withdrawn). The down migration reverses it.

## 8. Product catalogue (Prompt 4, D-047 to D-053)

**Module `catalogue`** (`src/modules/catalogue`) depends on `inventory` (it reuses `InventoryService.insertProduct` so bulk add and single create share one code path) and on the platform. It adds reads, categories, bulk add, conversion and photos; product writes and unit replacement remain in `inventory` because the PWA contract lives there.

- **Tenant path:** every query runs inside `Database.withBusiness`, so RLS scopes it; there is no `business_id` taken from a request. A product id from another business is "not found". Storage keys begin with the business id and are built by the server from the authenticated context.
- **Search:** `lower(...) LIKE` over name, SKU and barcode with escaped wildcards; keyset paging on (rank, lower(name), id) with an opaque, validated cursor.
- **Conversion:** `domain/convert.ts`, integers scaled by 10^6, half-up, no floats (D-004).
- **Photos:** `ObjectStorage` port (`storage/object-storage.ts`), `LocalDiskStorage` (keys restricted to a safe pattern, resolved path must stay under the root, write-then-rename), `MemoryStorage`, `DisabledStorage` (503). A Fastify content-type parser for `image/jpeg|png|webp` has its own limit (`MEDIA_MAX_BYTES`); the bytes are checked against the declared type before anything is stored; the row stores only the key.
- **Response filter:** binary bodies pass through the attendant cost-redaction interceptor unchanged.

### 8.0 Sync, projection and conflicts (Prompt 5, D-057 to D-060)

- **Ingest** (`InventoryService.pushEvents`): locks the business's `sync_state` row, allocates `seq`, stores each valid event once. Same id and content is a duplicate; same id, different content is `idempotency_conflict` (original kept, audited). Suspect events are stored unchanged and flagged.
- **Projection**: computed on read by replaying the log (`domain/projection.ts`) in `(occurred_at, id)` order, with a void ordered after its sale (D-057); arrival-order independent; negative-stock flags clear automatically when stock is received. `seq` is not used for replay; it is the ingestion order and cursor.
- **Pull**: `change_seq` triggers (migration 0008) feed `GET /sync/pull?since=`; `changeCursor` is read first so nothing is skipped.
- **Late events**: an event dated before an already-stored count of the same product is applied and flagged `out_of_order`. Events dated more than 24 h before receipt are flagged `clock_suspect` (D-064; before it there was no past-dated check).

### 8.1 Units and quantities (D-054, D-055, D-056)

- **Used units are frozen.** `InventoryService.replaceUnits` first checks whether a changed unit is named by any stock event and refuses with 409 (`unit_in_use`); migration `0007_unit_immutability` adds the backstop trigger and an index on `stock_event ((payload->>'unitId'))`. A different factor is a new unit row.
- **Two quantity formats, on purpose.** The sync API and the PWA product routes keep JSON numbers. Everything new (catalogue reads, conversion, bulk add) uses decimal strings parsed with scaled integers (`domain/convert.ts`). `decimalString` in `catalogue.schemas.ts` is the single validator for new request fields.
- **Storage.** Only `local` and `none` are valid `MEDIA_STORAGE` values. A new adapter must implement `ObjectStorage` and pass the adapter contract test (`catalogue.test.ts`).

## 9. Alerts, scheduled job and web push (Prompt 7, D-065)

- **Modules.** `modules/alerts` (service, controllers, job, push delivery, `push/push.port.ts`) is read-side over inventory: it evaluates through `InventoryService.alertConditions(trx, businessId, now)` (pure rules in `inventory/domain/alert-conditions.ts`) and writes only its own tables, never a stock event. `InventoryService.alerts()` and the old route were replaced by `AlertsController` at the same path.
- **Tables (migration 0011).** `alert` (history, unresolved-key unique), `alert_user_state` (per-user read/dismissed), `push_subscription` (unique per business and endpoint), `push_notice` (dedupe key: business, product, local day), `push_delivery` (unique per notice and subscription; status `pending|sending|sent|dead|skipped`, attempts, `next_attempt_at`, lease `locked_until`), `push_delivery_attempt` (append-only attempt history). All tenant tables have forced row-level security.
- **Worker.** Second entrypoint `src/worker.ts` (`WorkerModule`: platform plus alerts, no HTTP). No Redis or queue server: PostgreSQL advisory locks (one evaluation per business), unique constraints (idempotency) and `FOR UPDATE SKIP LOCKED` with a lease (one worker per delivery). The only un-scoped read is `alerts_list_businesses()` (ids). Any number of workers may run; the API process does not run the job.
- **Push port.** `PUSH_PORT` is provided by the platform module. `DisabledPush` (default) means nothing is planned or sent. `sendWithTimeout` bounds every call; `classifyPushStatus` and `retryDelayMs` hold the retry rules. Tests inject `FakePush` through `createApp(config, { push })`. No real adapter exists.
- **Flow of one pass.** lock -> replay stock -> upsert/resolve alerts -> (if provider configured and subscribers exist) one notice per product per local day -> one delivery per subscription -> claim due deliveries -> send with timeout -> record attempt -> sent / retry with backoff / dead / revoke gone subscription.
- **Read path (D-066).** `GET /alerts` only reads stored alerts and the caller's state; only the worker pass generates, refreshes and resolves them. The list is therefore as fresh as the last pass.

## 10. Reports and CSV export (Prompt 8, D-067)

`modules/reports` is read-only over the event log. Period figures (sales, voids, per-product sales, waste) are PostgreSQL aggregates over `stock_event` with `business_id` in every query and row-level security on top; the local-day boundaries are computed in SQL from `business.timezone`. Quantities on hand come from `InventoryService.stockPositions`, which reuses the existing replay and computes **no cost**. Money is only ever summed as integers; display uses `formatMinor` (integer arithmetic). The sales CSV is a stream that pages the log by keyset `(occurred_at, id)`; the other exports are built from a bounded result. CSV writing (`domain/csv.ts`) separates untrusted text (escaped, formula-guarded) from server-formatted figures. Stock value, cost of goods sold, gross margin and waste value are deliberately absent until D-005 is decided; responses list them under `withheld`. Index: `stock_event_reverses_idx` (migration 0011). Known scaling limit: figures that need stock on hand replay the whole history (measured 6.3 s at 300 000 events).

### 10.1 Exact costing (D-005, D-068)

Costing lives in the replay (`domain/projection.ts`) and `domain/money.ts`; the report functions in `modules/reports/domain/costing-report.ts` only add up what the replay produced. Each delivery batch has a cost state (`total`, `receivedMicro`, `usedMicro`, `usedCostMinor`, all bigint, kept after the batch empties). A draw is the difference of two cumulative half-up figures, so the draws of a batch always add up to its total. Every allocation carries `costMinor` (bigint or null for unknown). Sales that run past recorded stock wait in a per-product queue and are costed from the delivery that later covers them. Nothing is stored: the numbers are re-derived from the append-only events on every read (so they follow the D-057 replay order). Money crosses the API only as integers; the old float fields remain as informational values and feed no total.

## 6. Platform Operator authentication (D-071, 2026-12-16)

Two identities for platform staff, deliberately separate from business users (`app_user`, JWT access tokens, roles):

- **Dashboard** (`src/modules/operator-api`, `auth/operator-session.service.ts`, `auth/operator-mfa.ts`): email + password (Argon2id), mandatory TOTP, opaque `ops.` session tokens stored as hashes in `operator_session`, validated against the database on every request by the global `AccessGuard` (access kind `operator` with allowed stages). Used for registration invitations.
- **Command line** (`src/operator/`): Ed25519 signed commands and signed audit (D-045) for bootstrap, adding operators, disabling, dashboard credential provisioning and two-person Owner recovery.

Tables: `operator_account` (identity, never deleted), `operator_credential` (password hash, encrypted TOTP secret, recovery-code hashes), `operator_session`, `operator_request`, `operator_audit`. The application role has only the access in migrations 0013 and 0014. TOTP secrets are encrypted with `OPERATOR_MFA_KEY` (environment, not database). Operator sign-in does not touch business tenancy: no business id, no role, and a business token never opens operator routes (and the reverse).
