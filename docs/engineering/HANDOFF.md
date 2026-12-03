# Handoff

Last updated: 2026-12-03 · Phase: **Prompt 2 - Foundation (BE-01, BE-02, BE-03)** · State: **implemented; verified locally and by a green GitHub Actions run on `staging` (2026-12-03)**

## Completed

- **BE-01 platform:** NestJS 12 (Fastify) modular-monolith skeleton, zod-validated environment (development/test/staging/production rules), structured pino logs with redaction and request correlation ids, global validation pipe, stable error envelope, `GET /health` and `GET /ready`, Docker image, local PostgreSQL via Docker Compose, GitHub Actions CI. No staging deploy step (hosting unanswered, D-018).
- **BE-02 schema:** two hand-written SQL migrations (`0001_tenancy_identity`, `0002_catalogue_inventory`) with up and down files, runner with checksums and advisory lock, row-level security on every tenant table, append-only `stock_event`, composite tenant foreign keys, money as `bigint`, quantities as `numeric(20,6)`, UTC instants, date-only expiry with documented timezone semantics.
- **BE-03 contract:** deterministic `openapi/openapi.json`, generated typed client `clients/typescript/`, drift checks in tests and CI.
- No authentication or business features were implemented (Prompt 3 scope).

## Verification (all run on this machine, 2026-12-03)

| Command                                                                            | Result                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`                                                   | up to date                                                                                                                                                                                     |
| `pnpm format:check`                                                                | pass                                                                                                                                                                                           |
| `pnpm lint`                                                                        | pass, 0 errors/warnings (strict type-checked ruleset)                                                                                                                                          |
| `pnpm typecheck`                                                                   | pass (`strict`, `noUncheckedIndexedAccess`)                                                                                                                                                    |
| `pnpm test:unit`                                                                   | **8 files, 84 tests passed**                                                                                                                                                                   |
| `pnpm test:integration` (PostgreSQL 17 in Docker, port 54329)                      | **5 files, 73 tests passed**; 0 leftover `afro_test_*` databases afterwards                                                                                                                    |
| `pnpm build`                                                                       | pass                                                                                                                                                                                           |
| `node dist/scripts/generate-openapi.js --check`, `pnpm client:check`               | both "up to date"                                                                                                                                                                              |
| `node dist/scripts/migrate.js status / up / down 2 / up` against dev DB `afro_dev` | fresh DB reported pending (exit 1), up applied both, down 2 reverted both, up re-applied; runtime role grants applied                                                                          |
| Built server started against `afro_dev` as non-superuser `afro_app`                | `/health` 200; `/ready` 200 with `database up, migrations current, databaseRole ok`; unknown route returns documented 404 body with the supplied `x-request-id` echoed; `/openapi.json` served |
| `docker build -t afro-inventory-backend:local .`                                   | built (479 MB); container runs as uid 1000, contains `migrations/`, `/health` 200, `/ready` 503 when DB unreachable                                                                            |
| `actionlint` (Docker image) on `.github/workflows/ci.yml`                          | no findings                                                                                                                                                                                    |
| `gitleaks dir` on the working tree                                                 | no leaks found                                                                                                                                                                                 |

Bugs the tests caught while building (fixed, not skipped): the runtime role could not read `schema_migrations`, so readiness could never be green (D-022); my test for "database disappears" connected to the very database it was disabling; plain `TRUNCATE stock_event` is stopped by FKs, not the trigger (D-026).

## Verification re-run (2026-12-03, separate pass requested before Prompt 3)

Run from Git Bash (pnpm 9.15.9, Node 26.13.0 on the host; CI and Docker use Node 24). Docker Desktop was already running; compose Postgres 17 healthy on 127.0.0.1:54329.

| Command                                                                                             | Result                                                                                  |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`  | all exit 0                                                                              |
| `pnpm test:unit`                                                                                    | 8 files, **84 passed**, exit 0                                                          |
| `pnpm test:integration`                                                                             | 5 files, **73 passed**, exit 0; 0 leftover `afro_test_*` databases                      |
| `node dist/scripts/migrate.js status` on a brand-new empty DB (`afro_verify`, created then dropped) | `Pending: 0001_tenancy_identity, 0002_catalogue_inventory`, exit 1 (by design: pending) |
| `node dist/scripts/migrate.js up` on the same DB                                                    | `Applied: 0001..., 0002...`, exit 0; 12 tenant tables, all with RLS enabled and forced  |
| `node dist/scripts/migrate.js status` afterwards                                                    | `Pending: -`, exit 0                                                                    |

- **Real PostgreSQL:** yes. Integration tests (`test/support/test-db.ts`) connect to the Docker Postgres 17, create a `afro_test_<random>` database per file, run the real migrations and use a non-superuser role where RLS matters. No mocks or embedded substitutes; the helper refuses non-local hosts.
- **Schema from scratch:** proven twice, by the CLI run above and by `migrations.test.ts` (empty to latest, up/down/up identical, 0001 with data to latest).
- **GitHub Actions:** pushed to branch `staging` and run successfully on GitHub; see "GitHub Actions verification" below.
- **Environment note:** in PowerShell, `pnpm` fails with `MODULE_NOT_FOUND` for `C:\Program Files\nodejs\node_modules\corepack\dist\pnpm.js` (the Node 26 install no longer ships corepack). This is a host issue, not a repo defect; use Git Bash, or `npm i -g pnpm@9.15.9` fixes the shim for PowerShell.
- Outstanding failures: none. CI on GitHub has since been run and passed (below).

## GitHub Actions verification (2026-12-03)

Confirmed from the GitHub Actions API, not inferred.

| Item                | Value                                                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Run                 | https://github.com/descmd1/Neo-lab-backend/actions/runs/47143170492 (workflow `CI`, branch `staging`)                                    |
| Commit tested       | `9f3e981e953b99d123ab35ced3d9a7369262496a` (`ci: run workflow on pushes to staging`, on top of `4283b29`, the foundation commit)         |
| Status / conclusion | `completed` / `success` (single job `verify`, about 72 s)                                                                                |
| Runner              | `ubuntu-latest` (Linux)                                                                                                                  |
| Node                | set from `.nvmrc` (24) via `actions/setup-node`; GitHub's API does not report the resolved version, so it is not independently confirmed |
| PostgreSQL          | `postgres:17-alpine` service container on port 54329; the step `Integration tests (real PostgreSQL)` concluded `success`                 |

Every step concluded `success`: install (frozen lockfile), format check, lint, type-check, unit tests, integration tests, build, **OpenAPI is up to date**, **Generated TypeScript client is up to date**, **Docker image builds**.

**Local versus CI test counts (kept separate on purpose):**

- **Local (this machine, 2026-12-03):** 84 unit tests (8 files) and 73 PostgreSQL integration tests (5 files), all passed.
- **CI:** the unit and integration steps passed, but the totals were **not read** from the CI logs. Do not quote 84 or 73 as CI results until the logs are checked.

Scope of this verification: `staging` only. No run on `main`, no deployment.

## Files changed

New: `package.json`, `pnpm-lock.yaml`, `tsconfig*.json`, `vitest.*.ts`, `eslint.config.js`, Prettier/editor/git config, `.nvmrc`, `.env.example`, `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `docker/postgres-init.sql`, `.github/workflows/ci.yml`, `src/**`, `scripts/**`, `migrations/**`, `openapi/openapi.json`, `clients/typescript/**`, `test/**`. Modified: `README.md` (dev instructions), and `docs/engineering/*` (formatted with Prettier, plus new sections in ARCHITECTURE, DECISION_LOG D-020..D-029, TEST_STRATEGY). Nothing is committed; the working tree is uncommitted.

## Approved decisions confirmed before starting

D-002/D-006 (server ordering, accept sales into negative stock, flag), D-004 (per-product units), D-007 (minimal supplier), D-009 (no location), D-010 (Kysely + SQL migrations), D-012 (roles), D-013 (open: nothing destructive built), GitHub Actions for CI. No blocking decision remained for this phase.

## Not done / known limits (read these)

1. **CI has run on GitHub only for `staging`** (green, below). It has not run on `main`, which is still at the initial commit, and CI test totals were not read from the logs (only step conclusions).
2. **No deployment.** Hosting, secrets store, managed Postgres, SSL mode and the staging deploy step need D-018.
3. **`app_user` columns are provisional** (D-011 unanswered). BE-04 also needs a `SECURITY DEFINER` login lookup because RLS hides users before a business is selected.
4. **No role/audit/refresh-token/invite tables yet** (arrive with BE-04 to BE-06). No projection tables (BE-11).
5. **Application-level validation is still to come** for things the database cannot express (for example numeric inputs with more than 6 decimal places are silently rounded by `numeric(20,6)`; the API layer must reject them, per D-004).
6. `Database.withBusiness` is the only tenant data path, but nothing yet prevents a future module from importing the Kysely instance directly. The module-boundary lint (dependency-cruiser) is planned when the second module appears.
7. Prettier reformatted the earlier planning documents (tables re-aligned); content is unchanged except for the appended sections.

## Remaining decisions (none block Prompt 3 except D-011)

- **D-011 login identity and reset (blocks BE-04):** proposal unchanged: owner email + password; staff email-or-phone + password via owner invite code; no SMS in P0; owner reset by email (needs a provider) or manual during the pilot.
- D-013 erasure/retention (blocks any deletion feature), D-018 hosting/backups, attendant limits on stock-in/adjustment/count submit (D-012 note 1), photo storage provider, push mechanism.

## Exact next step

Wait for approval, then **Prompt 3: Identity (BE-04, BE-05, BE-06)** after D-011 is answered: password hashing (Argon2id), JWT access + rotating refresh tokens, `refresh_token`/`invite` migration, business onboarding in one tenant-scoped transaction, the `SECURITY DEFINER` login lookup, RBAC policy table implementing D-012, route x role matrix test, staff invites. The repository is pushed to `origin/staging` and CI is green there; nothing has been merged to `main` or deployed.
