# Handoff

Last updated: 2026-12-03 · Phase: **Prompt 3 review (BE-04, BE-05, BE-06 implemented)** · State: **Prompt 3 pushed to `origin/staging`, CI green for `f9b0046`; Prompt 4 not started; awaiting your decisions**

## Completed

- **BE-04 authentication and onboarding:** `POST /auth/register` (creates business, owner, device and first session in one tenant transaction), `/auth/login` (email or E.164 phone plus password), `/auth/refresh` (single-use rotating refresh token, reuse revokes the session), `/auth/logout`, `/auth/change-password`, `/auth/reset-password`, `GET /me`. Argon2id (Node `crypto.argon2`), HS256 access tokens with no role claim, sessions with an absolute lifetime, per-device sessions, sign-in rate limiting.
- **BE-05 RBAC (D-012 preserved):** one permission table in code. Owner and Manager are identical except managing Managers (Owner only). Attendant: sell, record spoilage, enter counts. Global default-deny guard, role read from PostgreSQL on every request, cost-redaction interceptor, route x role matrix test over every discovered route.
- **BE-06 staff and invites:** `POST/GET /staff/invites`, `DELETE /staff/invites/:id`, `POST /auth/accept-invite`, `GET /staff`, `PATCH /staff/:id` (rename, role, deactivate/reactivate), `POST /staff/:id/reset-code`. Invites expire, are single-use under a row lock, can be revoked, and cannot create an owner.
- **SECURITY DEFINER login lookup and RLS (the area you asked me to watch):** migration `0003_identity_access` adds trigger-maintained `login_identity` (no runtime privileges) and `auth_resolve_login(text)` (fixed `search_path`, returns two ids, EXECUTE only for the runtime role). All five new tenant tables (`auth_session`, `refresh_token`, `invite`, `password_reset`, `audit_log`) have forced RLS and composite tenant foreign keys. Tested with a non-superuser, non-BYPASSRLS schema owner. Details: ARCHITECTURE section 7, D-034.
- Audit log (append-only) for registration, invites, staff changes, reset codes, password changes, refresh reuse and denied privilege escalation (D-037).
- OpenAPI and TypeScript client regenerated (15 paths, bearer scheme, documented errors). `.env.example` has the new `AUTH_*` placeholders (no real secrets). README and `engines` say Node >= 24.7 (D-031).
- **Not touched:** frontend, P1 features (BE-24..27), `main`, any deployment. No catalogue, inventory, sync, alerts or reports code was written.

## Verification (this machine, 2026-12-03, Git Bash, pnpm 9.15.9, Node 26.13 host; PostgreSQL 17 in Docker on 127.0.0.1:54329)

| Command                                                                    | Result                                                                                                                                |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`                                                        | pass                                                                                                                                  |
| `pnpm lint`                                                                | pass, 0 errors (first run found 20 in new test files; all fixed, none suppressed)                                                     |
| `pnpm typecheck`                                                           | pass                                                                                                                                  |
| `pnpm build`                                                               | pass                                                                                                                                  |
| `pnpm test:unit`                                                           | **17 files, 357 tests passed**                                                                                                        |
| `pnpm test:integration` (real PostgreSQL, one throwaway database per file) | **12 files, 370 tests passed**; 0 leftover `afro_test_*` databases                                                                    |
| `node dist/scripts/generate-openapi.js --check`, `pnpm client:check`       | both "up to date"                                                                                                                     |
| `migrate.js status / up / status / down 3 / up` on an empty database       | 3 pending, then 3 applied, none pending, 3 reverted, 3 re-applied; 17 tables with RLS enabled and forced; database dropped afterwards |

Also run: `docker build -t afro-inventory-backend:local .` built; `gitleaks dir` (Docker image) found one false positive, the fake production secret in `env.schema.test.ts`, replaced by an obviously synthetic value, then reported no leaks.

**GitHub Actions (confirmed from the API):** https://github.com/descmd1/Neo-lab-backend/actions/runs/47156140605, branch `staging`, commit `f9b00467061e44d92df02c6acd557c4f2f2295b1`, `completed` / `success` in about 88 s. Every step succeeded: install, format, lint, type-check, unit tests, integration tests against the PostgreSQL service container, build, OpenAPI up to date, client up to date, Docker image builds. The CI test totals were not read from the logs.

For comparison, Prompt 2 had 84 unit and 73 integration tests. These are **local** counts. The CI totals for this commit are not known until GitHub runs it.

**Mutation sanity checks** (temporarily broken, tests confirmed to fail, then restored): invite single-use check removed (2 integration tests fail); manager-management rule made permissive (policy unit tests and 2 integration tests fail); deactivated-user check removed from the guard (**no test failed at first**, so I added one that sets the status directly in the database; it now fails under the mutation).

**Bugs the tests caught while building (fixed, not skipped):** a manager deactivating themselves was logged as a privilege escalation (policy reordered); stale OpenAPI assertions and drift; production config needed the new JWT secret; non-hex test hashes tripped a CHECK before the intended one; identical fake-clock timestamps made audit assertions flaky (now match by actor).

## Files changed

New: `migrations/0003_identity_access.{up,down}.sql`; `src/modules/auth/**`, `src/modules/tenancy/**`; `src/platform/clock.ts`, `src/platform/http/access.ts`, `src/platform/http/api-errors.ts`; unit tests beside the code; `test/integration/{auth,sessions,staff,rbac,isolation,login-lookup,identity-schema}.test.ts`; `test/support/{api,routes}.ts`. Modified: `package.json` (adds `jose`; engines), `pnpm-lock.yaml`, `src/app.module.ts`, `src/bootstrap.ts`, platform config/database/http/logging files, `.env.example`, `README.md`, `openapi/openapi.json`, `clients/typescript/schema.d.ts`, existing migration/config/openapi tests, and `docs/engineering/*`.

## Approved decisions used

D-011 (approved defaults), D-012 (permission model), D-010 (Kysely, SQL migrations). D-013 and D-018 remain open and nothing depending on them was built.

## Prompt 3 review (2026-12-03, requested before Prompt 4)

### Exact commands and results (re-run during the review, Git Bash, PostgreSQL 17 in Docker on 127.0.0.1:54329)

| Command                                                                                                                | Result                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `pnpm test:unit` (= `vitest run --config vitest.unit.config.ts`)                                                       | **17 files, 357 tests passed**                                     |
| `pnpm test:integration` (= `vitest run --config vitest.integration.config.ts`; real PostgreSQL, one database per file) | **12 files, 370 tests passed**; 0 leftover `afro_test_*` databases |

The other commands (format, lint, typecheck, build, OpenAPI and client checks, migrate up/down/up, docker build, gitleaks) are in the table above, from the original Prompt 3 run. The code has not changed since.

### Git and CI

- Prompt 3 **is committed and pushed** to `origin/staging`: feature commit `f9b00467061e44d92df02c6acd557c4f2f2295b1`, then docs commit `f2b9153`. Local `HEAD` equals `origin/staging` (`f2b9153`). Nothing on `main`, nothing deployed.
- GitHub Actions for `f9b0046`: run 47156140605, `completed` / `success`, all steps passed (confirmed from the API). The run for the docs commit `f2b9153` was **not** checked, and the commit made in this review has not been run on GitHub yet.

### Does the Owner/Manager model still match the agreed requirements (D-012)? Yes, with two caveats

I compared `src/modules/auth/rbac/permissions.ts` with every row of the D-012 table. Owner and Manager have identical permissions except `staff.manage_managers` (Owner only). The Attendant has only record sale, spoilage and count entry, never cost, never delete or archive, no reports or exports, no product edits, no staff management, no business settings. A unit test lists all 14 permissions for all three roles against an independently written copy of the table, so a change to the table fails the build. Role and status are read from the database on every request.

Caveats: (1) **only the staff routes exist yet**, so most permissions are enforced by the table but not by any route; they get end-to-end tests when their routes are built. (2) The attendant limits on stock-in, adjustment and count submit are my unconfirmed proposal (D-012 note 1). "Change ownership" is not implemented (D-012 itself puts it out of P0 scope).

### Unresolved decisions and status (full register: DECISION_LOG "Prompt 3 review")

Nothing here was resolved or assumed on your behalf.

| Decision                                                                          | Status                        | Implemented?                                       |
| --------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------- |
| **D-013** erasure and retention                                                   | **Open** until you approve    | No: nothing built                                  |
| **D-018** hosting, secrets, backups, deploy                                       | **Open** until you approve    | No: nothing built                                  |
| **D-035** owner password reset by email (needs an email provider)                 | Open                          | **No.** Manual only, no tool or runbook            |
| D-012 note 1: attendant limits on stock-in, adjust, count submit                  | Unconfirmed proposal          | Yes, as proposed                                   |
| **D-039** open registration                                                       | Not yet approved              | Yes, open, IP-limited only                         |
| **D-030** in-memory rate limiting                                                 | Not yet approved              | Yes, single instance only                          |
| **D-032** strict single-use refresh, no grace window                              | Not yet approved              | Yes                                                |
| D-031 Node >= 24.7; D-033 to D-038 design choices; token, invite and limit values | Not yet approved (my choices) | Yes, all configurable by environment where numeric |
| Ownership transfer                                                                | Not decided                   | No                                                 |

### Security implications you should weigh (details in DECISION_LOG D-040)

- **Open registration:** unlimited spam businesses beyond a per-IP limit; **registering an existing email returns an explicit "already exists" 409, so registration reveals which emails are registered**; unverified emails allow squatting someone else's address.
- **In-memory rate limiting:** one instance only, resets on restart; the per-account limit is a **temporary lock-out that also blocks the correct password, so anyone who knows an owner's email can keep that account locked out** (I had documented this wrongly as "no lock-out" until this review); per-IP limits are wrong if `TRUST_PROXY` is set wrongly behind a proxy (everyone shares one address, or the address can be forged).
- **Manual password resets:** an owner who forgets the password needs hand-written SQL from a database-owner, which is unaudited and has no defined identity check, so it is also a social-engineering target; staff reset codes are bearer secrets passed by hand and valid for 24 hours.

Other limits: upgrading an old password hash at login is unit-tested only; the guard and rate-limit service are tested through HTTP; nothing yet stops a future module importing the Kysely instance directly.

## Exact next step

Stop. Prompt 3 is complete and under review. Wait for your decisions on the table above before **Prompt 4**; nothing of it has been started. Nothing has been merged to `main` or deployed.
