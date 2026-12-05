# Handoff

Last updated: 2026-12-03 · Phase: **Prompt 3 follow-up: confirmed decisions applied (invite-only registration, operator recovery, progressive delay)** · State: **implemented, verified locally, pushed to `origin/staging` as `892dce8`, GitHub Actions green; Prompt 4 not started; awaiting your review**

## Where Prompt 3 stands

- **BE-04, BE-05, BE-06** (authentication, RBAC, staff invites) were delivered earlier (commit `f9b0046`, CI green). This follow-up applies your seven directions on top. Nothing about Prompt 4 has been started. No frontend change, no P1 feature, nothing on `main`, nothing deployed.

## Tenant model (D-041, as you stated it)

Many independent businesses, isolated in PostgreSQL (forced row-level security, composite tenant keys) and in the backend (one business per request transaction). Each business has **exactly one Owner**, created with the business when it registers; any number of Managers and Attendants. Owner and Manager have the same operational permissions; **only the Owner adds or removes Managers**. A Manager cannot promote anyone (including themselves) to Manager, cannot change anyone's role, cannot touch the Owner. Nobody changes their own role. Ownership transfer is not decided and not built.

## What changed in this follow-up

1. **Invite-only registration (direction 1, D-039/D-042).** `POST /auth/register` now needs a `registrationCode` issued by an operator. Checked before anything else (so a stranger learns nothing, not even whether an email exists), spent atomically with the sign-up. Migration `0004` adds `registration_invite` (global, hashes only; the application can read state and mark used, nothing else). Structured so public registration with email verification can replace `RegistrationInviteService` later.
2. **Owner recovery by an audited operator command (direction 2, D-035/D-043).** `operator owner-reset` issues a one-time code; the Owner chooses their own password; every device is signed out; operator never sees the password. Also `operator registration-invite create|list|revoke`. Every command is one transaction with its audit row (`operator_audit`, append-only), needs a written reason. Procedure and security implications: **`OPERATOR_RUNBOOK.md`**.
3. **Rate limiting (direction 3, D-030).** Kept in memory for the single-instance pilot, **with the requirement documented that Redis- or PostgreSQL-backed limiting must exist before horizontal scaling**.
4. **Progressive delays (direction 4, D-044).** Replaced the hard 15-minute lock-out (which let a stranger lock the real owner out) with per-account-and-address delays of 30 s doubling to the 15-minute window, an account-wide limit that slows only unfamiliar addresses, and an unchanged per-address cap. Also fixed a latent bug: password-change failures of different people shared one bucket.
5. **Refresh tokens (direction 5, D-032).** Strict single-use retained; no code change.
6. **Attendant restrictions (direction 6, D-012 note 1).** Retained; documented in the new **`PERMISSIONS_MATRIX.md`** (rows marked "Pilot restriction"); a unit test keeps that page identical to the code.
7. **Numeric defaults, D-031, D-033 to D-038 (direction 7).** Not approved by me. Every exact value, its purpose and implications are tabulated in DECISION_LOG ("Numeric defaults and design values"), each marked implemented, pending your approval.

**D-011 and D-012 are unchanged in substance.** D-011 is refined only by your own directions 1 and 2 (explained in DECISION_LOG). D-012's permissions are identical; its note 1 is now marked retained for the pilot.

## Approved decisions

D-011 (with the two refinements above), D-012 (with corrections; note 1 retained for the pilot), D-041 (tenant model), D-039 (invite-only registration), D-035 (manual owner recovery by operator command), D-030 (in-memory limiting for one instance; Redis/PostgreSQL before scaling), D-032 (strict single-use refresh), direction 4 (progressive delays instead of lock-out), D-010 and the earlier approved set (D-002, D-004, D-006, D-007, D-009, and the blanket approvals listed in DECISION_LOG).

## Decisions still requiring your approval

1. **D-013** erasure and retention: **Open.** Nothing built.
2. **D-018** hosting, secrets, backups, deploy: **Open.** Nothing built.
3. **D-044** progressive-delay design and thresholds (5 per address, 50 per account, 30 per address overall, 30 s doubling, 30-day familiar-address memory).
4. **D-042 and D-043** designs: registration code life (14 days), email binding default, the owner-recovery verification checklist (my suggestion, not enforceable), two-person rule (not built), recovery code life (24 h).
5. **All numeric defaults** (token, session, invite, reset, registration, limits, Argon2, password policy), **D-031** (Node 24.7+) and **D-033 to D-038**: implemented, not approved.
6. Open points I did not decide: `Retry-After` header on 429; ownership transfer; email provider (only if you later want self-service reset or public registration); notifying an Owner when a recovery code is issued.

## Verification (this machine, 2026-12-03, Git Bash, pnpm 9.15.9, Node 26.13 host, PostgreSQL 17 in Docker on 127.0.0.1:54329)

| Command                                                                                                                | Result                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`                                                       | all pass, 0 errors                                                                                                    |
| `pnpm test:unit` (= `vitest run --config vitest.unit.config.ts`)                                                       | **20 files, 390 tests passed**                                                                                        |
| `pnpm test:integration` (= `vitest run --config vitest.integration.config.ts`; real PostgreSQL, one database per file) | **14 files, 406 tests passed**; 0 leftover `afro_test_*` databases                                                    |
| `node dist/scripts/generate-openapi.js --check`, `pnpm client:check`                                                   | both up to date                                                                                                       |
| `migrate.js status / up / status / down 4 / up` on an empty database                                                   | 4 pending, 4 applied, none pending, 4 reverted, 4 re-applied; 17 forced-RLS tables; database dropped                  |
| Operator CLI against an empty migrated database                                                                        | code is the only stdout; missing reason and unknown email exit 1; audit rows written (checked by hand, not automated) |
| `docker build -t afro-inventory-backend:local .`                                                                       | exit 0; image contains `dist/scripts/operator.js` and migration 0004                                                  |
| `gitleaks dir` (Docker image)                                                                                          | no leaks found                                                                                                        |

Before this follow-up: 357 unit and 370 integration tests. **Mutation checks** (broken by hand, confirmed to fail, restored): registration spend without the single-use guard fails the race test; owner reset for non-owners fails the refusal test; lock-out keyed by account only fails 8 tests across the unit and integration suites; email binding not enforced fails its test.

Tests added or changed: `registration.test.ts` (18), `operator.test.ts` (13), new progressive-delay block in `auth.test.ts` (5), `rate-limit.service.test.ts`, `registration-code.test.ts`, `permissions-doc.test.ts`, additions to `attempt-limiter`, `env.schema` and `migrations` tests; the harness `api.register()` now obtains a registration code the way an operator does.

## Git and CI

- Committed and pushed to `origin/staging` only (author Agholor David, no attribution lines): **`892dce82bc81f846f751f6069b9d6e7e068798d5`**, on top of `1255a87` (the earlier review docs) and `f9b0046` (Prompt 3). Nothing on `main`, no force-push, nothing deployed.
- **GitHub Actions for `892dce8`**: run 47164137096, `completed` / `success` (confirmed from the API). Steps all `success`: install, format, lint, type-check, unit tests, integration tests against the PostgreSQL service container, build, OpenAPI up to date, client up to date, Docker image builds. The CI test totals were not read from the logs; the counts above are local.
- The docs-only commit that records this section has not itself been checked on GitHub.

## Known limits (unchanged unless stated)

- In-memory rate limiting is single-instance (D-030); scaling out needs Redis or PostgreSQL first.
- The operator audit is append-only by trigger; a database superuser can still disable triggers. It is evidence, not a lock. No external shipping until hosting (D-018) is decided.
- The identity check for owner recovery is a human process; the software cannot enforce it. No notification reaches the Owner.
- The CLI's argument parsing is checked by hand, not by an automated test. Upgrading an old password hash at login is covered only by unit tests of the decision.
- CI totals are not read from logs; the counts above are local.

## Exact next step

Stop. Wait for your review and your decisions on the "still requiring approval" list. **Prompt 4 has not been started.**
