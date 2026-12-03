# Handoff

Last updated: 2026-12-03 · Phase: **Prompt 3 - Identity and Access Management (BE-04, BE-05, BE-06)** · State: **implemented and verified locally; committed as `f9b0046` and pushed to `origin/staging`; GitHub Actions run confirmed green (below)**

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

## Unresolved decisions and known limits (read these)

1. **Owner password reset by email is NOT implemented (D-035).** It needs an email provider. In the pilot an owner who forgets their password needs a manual reset by someone with database access. Decide: provider, or accept manual for the pilot.
2. **Rate limiting is in process memory (D-030).** Correct for one API instance only; move it to PostgreSQL or Redis before scaling out.
3. **Refresh is strictly single-use (D-032).** A client that loses the response to a refresh call is signed out. Say if you want a short grace window.
4. **Registration is open (D-039)** and only IP-limited; no CAPTCHA or email verification.
5. **Attendant limits** on stock-in, adjustment and count submit are still my proposal (D-012 note 1); the permission table follows it and one line changes it.
6. **D-013 erasure/retention** and **D-018 hosting/backups** are still open. The audit log has no retention rule.
7. Upgrading an old password hash at login is covered by unit tests of the decision, not an end-to-end test. The guard and rate-limit service are tested through HTTP, not as mocked units.
8. CI step results are confirmed (above), but the CI test totals were not read from the logs; the counts in the table are local.
9. The new code reads `request.auth` and tenant-scopes through `Database.withBusiness`, but nothing yet prevents a future module from importing the Kysely instance directly (dependency-cruiser planned once more modules exist).

## Exact next step

Stop. Prompt 3 is complete. Wait for your review and approval before **Prompt 4**; nothing of it has been started. Nothing has been merged to `main` or deployed.
