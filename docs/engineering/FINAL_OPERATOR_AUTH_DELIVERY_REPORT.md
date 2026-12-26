# Final delivery report: Platform Operator authentication (backend)

Date: 2026-12-16. Backend repository only. The frontend repository was not modified. Nothing was pushed, merged or deployed, and no pull request exists.

## 1. Executive summary

Verdict: **ready for a pull request** (backend), **not ready for production** (see section 9).

The branch adds a Platform Operator area to the backend: dashboard sign-in with email, password and a mandatory authenticator app (TOTP); revocable server-side sessions; registration-invitation management for new business owners; a two-person
credential-reset process; and an updated, documented API for the frontend developer. The signed command line, two-person Owner recovery (D-043) and the original operator identity model (D-045) remain in force for provisioning and recovery.

This independent review found and fixed real problems (section 5), merged the branch with the `main` that had moved underneath it, and re-ran the complete verification.

## 2. Verified branch and commit information

| Item                                        | Verified value                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository / remote                         | `C:\Users\USER\Neo-lab-backend` / `https://github.com/descmd1/Neo-lab-backend.git`                                                                                                                                                                                                      |
| Branch                                      | `feature/operator-session-auth` (local only; **not on the remote**: the remote has no such branch)                                                                                                                                                                                      |
| Commits on the branch since the old base    | `d358ba2` (D-070), `3f280ad` (D-071), `4c00296` (D-072, present), `5353521` (merge of `origin/main`), plus the final-review commit (section 11)                                                                                                                                         |
| Old base                                    | `ffbc1af` (main at the time)                                                                                                                                                                                                                                                            |
| Actual target                               | `origin/main` = `8c4081e` (PR #8, Step 2A, had been merged after the branch was created)                                                                                                                                                                                                |
| Conflict with the target before this review | one: `docs/engineering/DECISION_LOG.md` (D-069 vs D-070 to D-072). Resolved by keeping both, in number order                                                                                                                                                                            |
| Author of every commit                      | `Agholor David <agholordavid19@gmail.com>`; no Claude attribution in any commit message (checked)                                                                                                                                                                                       |
| Included files                              | migrations 0013 to 0015, source, tests, docs, OpenAPI, generated client, `package.json` and `pnpm-lock.yaml` (the `otpauth` dependency), `.env.example` (an empty `OPERATOR_MFA_KEY=` template only). A scan of the branch diff found no secret, key, `.env`, dump, log or scratch file |

## 3. Scope of implementation

1. **Registration invitations over HTTP (D-070):** create, list, detail, revoke; 256-bit code shown once, hash-only storage, email-bound, 1 to 90 days, single use. Migration 0013.
2. **Dashboard sign-in (D-071):** Argon2id password, TOTP, recovery codes, opaque revocable sessions (15 min idle, 8 h cap), encrypted TOTP secrets (`OPERATOR_MFA_KEY`), unsigned audit written in the same transaction, a database guarantee that no invitation exists without its audit row. Migration 0014.
3. **Credential reset and hardening (D-072):** two-person reset (request, approval by a different operator, one-time claim by the target), `set-credentials` limited to your own first time, password change needs current password and authenticator code, `no-store` on every operator response, key validation. Migration 0015.
4. **This review:** recovery-code sign-in forces re-enrolment; database-level approval check for credential resets; extra tests; merge with `main`; documentation; handover.

## 4. Independent security review: what was examined and what was found

Method: code reading of the operator authentication, session, MFA, audit, command-line and migration code; the migrations 0013 to 0015 with their down files; grants; existing tests; adversarial attempts expressed as tests; the full suite after merging with `main`.

| Area                        | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Operator authentication  | Password: Argon2id through the same `PasswordService` as business users; constant-time handling of unknown accounts; disabled accounts only revealed after a correct password. Brute force: shared limiter with progressive delays, separate counters for password, MFA and password change, five wrong MFA codes end the session. TOTP: RFC 6238 vectors pass; each 30-second step usable once through an atomic compare-and-set (two simultaneous sign-ins with one code: exactly one succeeds, tested). Sessions: opaque 256-bit tokens, hashed, rotated at each stage, re-checked in the database per request. Business tokens and operator tokens never open each other's routes (tested for Owner, Manager, Attendant and malformed tokens on every operator route). **Defect found and fixed: recovery-code sign-in did not force re-enrolment.**            |
| B. Credential reset         | Verified by tests and a read of the code: requester cannot approve; approver must be a different active operator; request and approval signed and verified; request expires after 24 h and the approved claim after 24 h; claim only by the target, once; replay refused; refusals audited; the temporary password is printed only to the target and appears in no audit row or response; target sessions end on claim; authenticator and recovery codes cleared; signed audit names requester, approver and target and `audit-verify` passes. `set-credentials` refuses any other handle and any existing credential, so it cannot take over another operator. **Defect found and fixed: the database did not itself require an approved request before a claimable reset could be inserted** (it relied on the command). A trigger now enforces that, with tests. |
| C. D-043                    | Unchanged and green: `operator.test.ts` 30/30 (two distinct operators, requester cannot approve, disabled operators cannot approve). No code path of Owner recovery was modified; the shared request guard function was extended only with one immutable column.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D. Registration invitations | 256-bit random code, hash-only (tested), email-bound, expiry and revocation, single-use atomic redemption, concurrent redemption (5-way race: one business, one owner), forced failure after the code is spent rolls back everything, one-character tampering refused, no code in logs or responses after creation (`log-privacy` with operator canaries).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| E. Audit and privacy        | Sensitive operations write operator audit rows in the same transaction; metadata holds ids, emails and times, never a secret (tested). `Cache-Control: no-store` is set for every response under `/platform/operator`, including guard 401s and limiter 429s (tested). **Finding (privacy):** the invitee's email address is stored in `registration_invite` and in the append-only `operator_audit`; append-only means it cannot be erased. See section 9.                                                                                                                                                                                                                                                                                                                                                                                                         |
| F. Database                 | Migrations 0013 to 0015 apply, revert and re-apply with an identical schema (tested); Kysely types match (`schema-drift`); grants verified from the application role (cannot read the audit, edit accounts, create or delete credentials, forge signed or off-list audit rows, or touch credential resets). 0015's down migration **refuses** once a credential-reset request exists (signed history must not be deleted); tested, and documented in D-072. Operational consequence: a database that has used the reset feature cannot be rolled back past 0015.                                                                                                                                                                                                                                                                                                    |

### The six known gaps, classified

| #   | Gap                                                                  | Classification                                                               | Reason                                                                                                                                                                                                                                                                                            |
| --- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Dashboard audit rows are unsigned                                    | **Acceptable documented limitation**                                         | Chosen in D-071; the application holds no operator key; signed rows remain for reset, recovery and lifecycle; documented in D-071, OPERATOR_API.md and the review. Revisit if the dashboard gains more powerful actions                                                                           |
| 2   | `OPERATOR_MFA_KEY` is in the application environment                 | **Must fix before production** (configuration), acceptable for the PR        | The code validates the key, supports rotation and tests it; production still needs the key generated, stored in the host's secret store and a rotation owner. No KMS exists; a KMS is a later improvement                                                                                         |
| 3   | Rate limits in memory                                                | **Must fix before production** (operating constraint), acceptable for the PR | One API instance only, and `TRUST_PROXY` must be correct: it defaults to `false`, so behind Render's proxy every client appears to share one address and an attacker could lock operators out of sign-in. Set `TRUST_PROXY=true` and verify. Shared limiting is required before a second instance |
| 4   | Operator sessions are never deleted                                  | **Must fix before production** (a prune), acceptable for the PR              | Growth is bounded by the login limit and expired or revoked rows are refused, so it is not a security hole; add a scheduled prune before long-term use                                                                                                                                            |
| 5   | Recovery-code sign-in did not force re-enrolment                     | **Must fix before PR: FIXED**                                                | See section 5                                                                                                                                                                                                                                                                                     |
| 6   | Operator tables rely on application controls, not row-level security | **Acceptable documented limitation**                                         | They are global, not tenant-owned; column grants and policies narrow the application role, and the guard separates token types. A compromised application can still overwrite a credential hash. Consider a separate database role for operator tables later                                      |

## 5. Findings fixed in this review

| #   | Finding                                                                                                            | Severity                           | Fix                                                                                                                                                                                             | Tests                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | Branch was based on an old `main`; PR #8 had since merged and conflicted                                           | Process, would have blocked the PR | `origin/main` merged into the branch (merge commit `5353521`), conflict resolved                                                                                                                | Full re-verification (section 6)                                                                                  |
| 2   | A recovery code signed the operator straight in, leaving a possibly lost or compromised authenticator in place     | Medium                             | Recovery-code sign-in discards the authenticator and remaining codes and returns `mfa_enrolment_required`; confirming a new authenticator issues 10 new codes; dashboard stays closed meanwhile | `operator-api.test.ts` (recovery forces enrolment; recovery code authorising a password change)                   |
| 3   | The database did not itself require an approved two-person request before a claimable credential reset could exist | Medium (defence in depth)          | Trigger `operator_credential_reset_requires_approval` in migration 0015 (unreleased, so amended in place), with a down step                                                                     | `operator-credential-reset.test.ts` (direct inserts refused)                                                      |
| 4   | Untested claims: encryption-key rotation end to end, 0015 down refusal                                             | Test gap                           | Added                                                                                                                                                                                           | `operator-api.test.ts` (rotation, previous key removed afterwards), `migrations.test.ts` (down refuses after use) |

## 6. Test results (actual, this machine, after all changes; PostgreSQL 17 in Docker)

| Check                                                            | Result                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build` | pass                                                                                                                                                                                                                                                                                                                                       |
| `pnpm openapi:check`, `pnpm client:check`                        | up to date                                                                                                                                                                                                                                                                                                                                 |
| `pnpm install --frozen-lockfile`                                 | already up to date (the lockfile matches `package.json`)                                                                                                                                                                                                                                                                                   |
| `pnpm test:unit`                                                 | **611/611**, 33 files                                                                                                                                                                                                                                                                                                                      |
| `pnpm test:integration` (full)                                   | **1032/1032**, 34 files, 316.7 s, no failure, no skip                                                                                                                                                                                                                                                                                      |
| Selected files in that run                                       | operator-api 38, operator-credential-reset 12, operator (D-043 and signed operations) 30, registration 25, attendant-void 15 (Step 2A, from `main`), rbac 248, tenant-sweep 14, isolation 38, migrations 20, log-privacy 3                                                                                                                 |
| 300,000-event report test                                        | passed in the full run in 54.7 s (seeding 41.5 s, previously about 100 s alone); the seed skips per-row foreign-key checks for that one statement only, and the test still fails if any event points at a missing device, user or product (post-seed integrity query, expected 0). The plan assertions and the 300 s timeout are unchanged |

Earlier numbers (611, 1013, 11 and 36) were treated as history; the current ones are above.

## 7. Regression review (no existing behaviour broken)

Checked by the full suite: business sign-in and sessions, Owner, Manager and Attendant permissions (rbac 248 cases, including the Attendant cost and margin redaction suites), tenant isolation (isolation, tenant-sweep, cross-tenant tests), registration and invite redemption, the existing command-line provisioning, two-person Owner recovery,
OpenAPI and the generated client, all earlier migrations, reports and inventory (including the merged Step 2A Attendant void rules). `README.md` does not document operator setup; the operator documentation is in `docs/engineering/` (`OPERATOR_API.md`, `OPERATOR_RUNBOOK.md`, D-070 to D-072, the handover and the reviews).

## 8. Migration review

| Migration                      | Purpose                                                                       | Reversible                                                                                 | Notes                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| 0013_operator_api              | narrow policies and column grants for the operator API; revoke guard          | yes (tested up, down, up)                                                                  |                                                                         |
| 0014_operator_web_auth         | credentials, sessions, unsigned-audit policy, audit-before-invitation trigger | yes (tested)                                                                               | down deletes dashboard credentials and sessions                         |
| 0015_operator_credential_reset | third request kind, claimable resets, approval trigger                        | yes **until a credential-reset request exists**; then the down migration refuses by design | do not plan to roll back past it after use; restore from backup instead |

Not run against production. Apply to staging first, after a verified backup.

## 9. Production readiness

**Ready for the pull request:** code, migrations, tests, OpenAPI and client, documentation, handover.

**Required before production (none done, none attempted):**

1. Generate `OPERATOR_MFA_KEY` and store it in the host's secret store (Render); name its rotation owner; never commit it. Without it the operator sign-in answers 503.
2. Set `TRUST_PROXY` to the confirmed number of proxy hops (not `true`, which D-076 refuses in staging and production) on Render and verify the client address the API sees; run a single API instance.
3. Take a verified database backup, then apply migrations 0013 to 0015 to staging, then production.
4. Provision at least two operators with their own keys (needed for approvals and Owner recovery), then each one's dashboard credentials.
5. Backup and restore readiness, monitoring and alerting (including on operator audit activity), and error reporting.
6. A scheduled prune of old `operator_session` rows.
7. **Privacy decision:** invitee email addresses live in an append-only audit table; decide retention, legal basis and the erasure position (NDPA/GDPR) before production.
8. Decide email delivery of registration codes and of security notifications (credential resets, new sign-ins); none exists, so nobody is told when a reset happens except through the audit.
9. A second human reviewer of the migrations and the signed-command code.

**Can be deferred:** KMS for the encryption key, shared (Redis or database) rate limiting, a separate database role or row-level security for operator tables, signing dashboard audit rows, WebAuthn, a session list for operators.

## 10. Frontend handover status

`docs/engineering/PLATFORM_OPERATOR_FRONTEND_API_HANDOVER.md` was re-checked against the implemented behaviour and updated for recovery codes (re-enrolment), password change (needs a code), `no-store`, and the fact that operator accounts and credential resets are command-line workflows, not endpoints. The frontend repository `C:\Users\USER\Neo-lab-frontend` was **not** touched in this task
(clean working tree, branch `feature/operator-registration-invites`, local commit `464610b`, never pushed). That earlier local commit is the previous accidental work; the frontend developer's team owns that repository and the backend developer takes no action on it.

## 11. Git and delivery status

- **Update after merge (2026-12-17):** this section was written before the pull request existed. The branch was later pushed, **PR #9 was opened and merged to `main` as a merge commit (`dcfbecd`, feature head `b59ae41`)**, and CI and Security (including the Secret scan after the narrow `.gitleaksignore`, see `PR_9_GITLEAKS_INVESTIGATION.md`) completed successfully on the PR head and on the merge commit. Nothing has been deployed and no production migration has been applied.
- _As originally written:_ the branch existed only on this machine, nothing had been pushed, no PR existed and no CI had run for these commits.
- CI (`.github/workflows/ci.yml`) runs on pull requests: install with a frozen lockfile, format, lint, typecheck, unit tests, integration tests against a PostgreSQL 17 service, build, OpenAPI check, client check, Docker image build. `security.yml` is report-only.
- **Remote verification, honestly:** `gh` is not installed and no authentication is available. Using the public GitHub API without a token: `main` at `8c4081e` has a successful CI and Security run; PRs #6 to #8 are merged; **branch protection is not readable (401)**, so required checks are unknown.
- The final-review commit holds: the recovery-code and database fixes, the new tests, the documentation updates and this report.

## 12. Outstanding decisions for the owner

1. Approve pushing `feature/operator-session-auth` and opening the backend pull request against `main` (nothing pushed yet).
2. Privacy: retention and erasure position for invitee email addresses in the append-only operator audit.
3. Email delivery: provider and timing for registration codes and security notifications.
4. Production plan: who holds and rotates `OPERATOR_MFA_KEY`, who the first two operators are, and the migration window with a verified backup.
5. Whether to add a session-prune job now or before the first production use.

## 13. Recommended pull request

**Target branch:** `main`. **Scope:** backend only.

**Title:** `feat(operator): Platform Operator dashboard authentication, registration invitations and two-person credential reset (D-070 to D-072)`

**Description:**

> ### What
>
> Adds a Platform Operator area to the backend so a platform operator can create, list and revoke registration invitations for new business owners, with secure sign-in.
>
> - Email + password (Argon2id) + mandatory authenticator-app (TOTP) sign-in; opaque, revocable server-side sessions (15 min idle, 8 h cap); recovery codes (using one forces a new authenticator).
> - Registration invitations: 256-bit codes shown once, hash-only storage, bound to one email, 1 to 90 days, single use, revocable. `POST /auth/register` is unchanged.
> - Operator credentials are provisioned and reset only through the signed command line: `set-credentials` for your own first time; a two-person reset (request, approval by a different operator, one-time claim by the target). No HTTP endpoint creates or resets operators.
> - Two-person Owner recovery (D-043) and the signed operator identity model (D-045) are unchanged; D-071 and D-072 amend D-045 for routine dashboard work and are documented.
> - `Cache-Control: no-store` on all operator responses; encrypted TOTP secrets (`OPERATOR_MFA_KEY`); audit written in the same transaction as each action.
>
> ### Database
>
> Migrations `0013_operator_api`, `0014_operator_web_auth`, `0015_operator_credential_reset` (up and down tested; 0015 refuses to roll back once a credential-reset request exists). Not applied anywhere but disposable test databases.
>
> ### Also in this PR
>
> Merge of `main` (Step 2A); the 300,000-event report test now seeds in about 35 s instead of about 100 s with an integrity check (cause: per-row foreign-key checks).
>
> ### Testing
>
> Format, lint, typecheck, build, OpenAPI and client checks pass. Unit 611/611. Full integration 1032/1032 (34 files). New tests: `operator-api` (38), `operator-credential-reset` (12), TOTP unit tests (RFC 6238 vectors), registration rollback, concurrency and tampering.
>
> ### Not production-ready yet (see `docs/engineering/FINAL_OPERATOR_AUTH_DELIVERY_REPORT.md` section 9)
>
> Needs `OPERATOR_MFA_KEY`, `TRUST_PROXY` as a confirmed proxy hop count or `false` (D-076), a single API instance, a verified backup and migrations 0013 to 0015, two provisioned operators, a session prune, and decisions on email delivery and audit-email retention.
>
> ### Frontend
>
> Backend only. The frontend developer implements the UI from `docs/engineering/PLATFORM_OPERATOR_FRONTEND_API_HANDOVER.md`.

**Expected checks after the PR is opened:** CI `verify` (install, format, lint, typecheck, unit, integration, build, OpenAPI check, client check, Docker build) must pass; `Security` runs report-only. Expect a CI run of about 5 to 10 minutes. Branch protection and required reviews could not be read.

**Plain-language summary for the boss:** We built the secure sign-in for the people who run the platform, and the screen-ready backend for giving a new business owner an invitation code. An operator signs in with a password and a phone authenticator, generates a one-time code for a named email address, and gives it to the new owner, who then registers. Changing another operator's access needs two different operators to agree,
and the person affected finishes it themselves, so nobody can quietly take over someone else's login. Everything is recorded. It is tested and ready for review, but it is not ready to go live: before launch we must set a secret key, configure the server correctly, take a backup, set up at least two operators and decide how long invitation email addresses are kept and whether invitations are emailed automatically.
