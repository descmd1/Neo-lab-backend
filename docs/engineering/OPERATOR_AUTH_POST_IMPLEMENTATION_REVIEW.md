# Operator authentication: post-implementation security review and hardening

Date: 2026-12-16. Branch `feature/operator-session-auth`, base commit `3f280ad`; the changes described here are the next commit on that branch.
Legend: **VERIFIED** (read in code or run), **OPEN** (needs a decision or later work), **GAP** (remaining security limitation).
Nothing was pushed, merged or deployed. The frontend repository was not touched.

## 1. Credential-reset security changes (D-072)

**How `set-credentials` worked before (VERIFIED, `src/operator/commands.ts`, `setOperatorCredentials`).** Any active operator, authenticated only by their own signing key and the database-owner connection, could
set or replace the dashboard email and a temporary password of **any** operator, clear that operator's authenticator and end their sessions, and was shown the new temporary password. Consequence: operator A could reset
operator B, enrol their own authenticator, and sign in to the dashboard as B. It was signed and attributed to A, but it was a one-person takeover path and not two-person.

**What changed.**

- `set-credentials` is now only for **your own, first-time** dashboard sign-in. It refuses another handle and refuses an operator who already has credentials, with a message pointing to the two-person process.
- New two-person flow, built on the same request machinery as Owner recovery and adding an operator (migration `0015_operator_credential_reset`):

```
operator account request-credential-reset --key <file> --handle <target> --channel "<how identity was confirmed>" --reason <text>   # any active operator (may be the target)
operator account approve-credential-reset --key <file> --request-id <id> --note <text>                                          # a DIFFERENT active operator
operator account claim-credentials        --key <file> --request-id <id> [--email <email>]                                      # the TARGET, own key, once, within 24 h
operator account reject-request | cancel-request --key <file> --request-id <id> --note <text>
```

- **Two distinct, independently authenticated operators:** the request and the approval are each signed with that operator's Ed25519 key and verified against the registered public key. The database refuses an approval by the
  requester (CHECK `operator_request_check6` and the guard trigger) and requires both to be active at the moment of the decision (trigger). Tested, including a direct SQL attempt.
- **Replay:** approval opens one row in `operator_credential_reset`; a claim is one atomic `UPDATE ... WHERE claimed_at IS NULL AND expires_at > now`, so a second claim changes nothing and is refused and audited. A claimed row can
  never change and no row can be deleted (trigger). The claim re-verifies the requester's and the approver's signatures against their registered keys before applying anything.
- **Who gets the password:** nobody except the target. Approval shows no password. The target, proving themselves with their own key, receives the temporary password once on their own terminal. Claims by the requester, the approver or anyone else are refused (`not_target`).
- **Effects of the claim:** password replaced (Argon2id hash of a 120-bit random temporary password, change forced at first sign-in), authenticator and recovery codes cleared, **all of the target's dashboard sessions ended**.
- **Audit:** `operator.credential_reset_requested` (requester), `operator.credential_reset_approved` (approver, co-operator = requester), `operator.credentials_reset_claimed` (target, co-operator = approver, metadata names requester, approver and target), plus signed refusals
  (`..._approval_refused`, `operator.credentials_claim_refused`). All are signed rows verified by `operator audit-verify`. The temporary password is in no audit row, log or response (test).
- **Expiry:** the request lives 24 hours, the approved claim 24 hours. **No HTTP endpoint** creates or resets operators or credentials (the exact route set is pinned in `rbac.test.ts`, and `POST /platform/operator/accounts` is 404).
- **Own password change (decision 2):** `POST /platform/operator/auth/password/change` now needs the current password **and** a current authenticator code (or a one-time recovery code) once an authenticator is enrolled. The code is consumed with the same atomic
  replay guard as sign-in, in the same transaction as the password update; a wrong code leaves the password unchanged and counts toward ending the session. A first sign-in with a temporary password has no authenticator yet, so only the current password applies there.
- **Preserved:** D-043 Owner recovery (unchanged, `operator.test.ts` passes), signed CLI bootstrap/add/disable, the email/password/TOTP dashboard model.

**Decision log:** D-072 (resolves the open item in D-071). **Not weakened:** D-043, D-045's remaining requirements, tenant isolation, audit integrity.

## 2. Performance investigation: the 300,000-event report-index test

**Symptom (VERIFIED, earlier runs):** about 100-122 s alone, timed out at 300 s in some full-suite runs (it appeared as the only failure in the last two full runs of the previous task).

**Where the time goes (measured, alone, with phase timings added to the test):**

| Phase                                                             | Time alone                        |
| ----------------------------------------------------------------- | --------------------------------- |
| Seeding 350,000 events + `ANALYZE`                                | **90 s** of ~103 s                |
| `GET /reports/movers` (in-application replay of 300k events)      | 7.8 s                             |
| `GET /reports/sales` and the plan queries (the system under test) | 38-105 ms; plan execution 3-60 ms |

So the report queries and indexes are **not** the problem: they take milliseconds. The test spends its time building its own data.

**Hypotheses tested.**

1. _Random-UUID B-tree inserts make seeding slow._ **Refuted.** With sequential ids seeding took 86 s instead of 90 s; it also changed the "without the index" plan and broke the test's assertion, so it was reverted.
2. _Foreign-key checks dominate._ **Confirmed** with a probe (100,000 rows, same insert): 26.1 s with the five per-row foreign-key checks, 5.1 s with them skipped (`session_replication_role = replica`). The 12 indexes are not the main cost.
3. _Leftover state from earlier tests._ **Not supported:** every test file creates and drops its own database (0 leftover `afro_test*` databases found; the test's database is created empty and migrated). No state carries over.
4. _Resource contention._ **Supported as the cause of the full-suite slowdown:** the machine has 4 logical CPUs and all test files run in parallel workers against one Postgres container (default `shared_buffers` 128 MB, fsync on). Seeding is I/O- and CPU-bound, so it stretched when other suites ran at the same time.

**Change (evidence-based, not a timeout change).** The seed insert in `test/integration/reports-performance.test.ts` skips per-row foreign-key checks for that statement only. Every id it uses is a real, existing row, and the test now **verifies after seeding that
no event points at a missing device, user or product** (0 dangling). If the role is not a superuser the normal slower insert is used. The plan assertions are unchanged; phase timings are printed so a future slowdown shows which phase is slow. The 300 s timeout is unchanged.

**Results (this machine, PostgreSQL 17 in Docker, 4 logical CPUs):**

| Run                                      | Seeding         | Whole test                             |
| ---------------------------------------- | --------------- | -------------------------------------- |
| Alone, before                            | 90.2 s          | 103-122 s                              |
| Alone, after                             | 19.9 s          | **34.6 s**                             |
| In the full suite, after (run 1 / run 2) | 35.6 s / 39.7 s | **48.7 s / 51.8 s**, passed both times |

Remaining honest caveat: the test still slows about 1.5x under full-suite contention and `GET /reports/movers` (replaying 300k events in the application) takes 8-10 s; a stored projection is a separate backlog item. **Is the timeout appropriate?** Yes: it now has about 6x headroom
over the in-suite time; it was not raised.

## 3. Security review of the operator authentication

| Area                                          | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TOTP secret encryption and `OPERATOR_MFA_KEY` | VERIFIED: AES-256-GCM, fresh 96-bit nonce per encryption, additional authenticated data = operator id (a secret copied to another operator's row does not decrypt), tamper and wrong key refused (unit tests). The key must be exactly 32 bytes in canonical base64 and must not look degenerate (all-zero or fewer than 8 distinct bytes); errors name the variable, never the value (test). Not set: operator sign-in answers 503. Rotation: `OPERATOR_MFA_KEY_PREVIOUS`; a secret decrypted with the previous key is re-encrypted with the current one on the next successful code (test). Not in `describeConfig`, so never in the startup log. **GAP:** the key lives in the application's environment; a fully compromised application server has both key and ciphertext. No KMS exists. After a rotation the previous key must stay until every operator has signed in once or been reset. |
| MFA recovery and re-enrolment                 | VERIFIED: 10 recovery codes, 60 random bits each, only SHA-256 stored, each works once (test); enrolment must be confirmed with a valid code before MFA is active; re-enrolment happens only through the two-person reset. **GAP:** signing in with a recovery code does not force re-enrolment; the operator should request a reset afterwards. Losing both the authenticator and the signing key means disable-and-re-add.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Session revocation                            | VERIFIED (tests): logout, revoke-all, password change, credential-reset claim and disabling an operator (command and database state) end sessions; each request re-checks the database, so it takes effect at once. Idle 15 min, hard cap 8 h, pending steps 5 min. **GAP:** no job deletes old `operator_session` rows (growth is bounded by the login rate limit); one operator cannot see or end a colleague's sessions except by disabling them or a two-person reset.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Disabled operators                            | VERIFIED: refused at login (403 after a correct password), existing sessions 401 on the next request, cannot approve or request resets, the audit policy refuses privileged rows for them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Rate limiting                                 | VERIFIED: login per account+address with progressive delays, per account, per address; password change and MFA have their own counters; five wrong MFA codes end the pending session; a successful code or password clears the pair. **GAP:** counters are in memory: a restart resets them and more than one API instance multiplies the allowance. Behind Render's proxy the address used for limits depends on `TRUST_PROXY`; verify it in the deployed environment.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Audit consistency                             | VERIFIED: sign-in events, MFA, password change, logout, revoke-all, invitation create/revoke write an `operator_audit` row in the same transaction (an audit failure aborts the action; tested for invitations and for login). The database refuses to commit an invitation or revocation without its audit row. Credential resets are signed. **GAP:** dashboard rows are unsigned and server-written, so a compromised application server (or the database-owner credential) can forge them; a failed-login audit row is best-effort and not written for an unknown email (no operator to attribute it to).                                                                                                                                                                                                                                                                                      |
| Database grants and RLS                       | VERIFIED: the application role cannot create or delete credentials, read the audit, edit accounts, read operator requests or credential resets, or insert signed or off-list audit rows (tests). **GAP:** operator tables are global and use `USING (true)` policies with column grants; the barrier against a business request touching them is the application code and the operator-token guard, not RLS. The application can overwrite a credential's hash, so a compromised application can take over a dashboard identity.                                                                                                                                                                                                                                                                                                                                                                   |
| Secret handling and logging                   | VERIFIED: passwords, temporary passwords, TOTP secrets, recovery codes, session tokens and registration codes are absent from the captured debug log and from audit rows (`log-privacy.test.ts`, `operator-api.test.ts`); request lines log the path only; `Authorization` is redacted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Cache-Control                                 | **Fixed in this review.** Before, `no-store` was set by an interceptor, which runs after the guard, so a 401 or 429 from the guard lacked it (bodies held no secret). It is now set for every response under `/platform/operator`, including errors (test), and business routes are unaffected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Concurrency                                   | VERIFIED: two simultaneous sign-ins with the same authenticator code, exactly one succeeds (test); concurrent claims of one reset cannot both succeed (atomic update).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## 4. Remaining gaps and production-readiness checklist

**Not production-ready.** Outstanding items:

1. **Set `OPERATOR_MFA_KEY`** (and plan rotation) in the host's secret store; without it the dashboard login answers 503.
2. **Apply migrations 0013, 0014, 0015** to the staging then production database, after a verified backup; they have tested down files except that 0015 refuses to roll back once a credential-reset request exists.
3. **Provision at least two operators** (needed for approvals), each with their own key, then each their dashboard credentials. With one operator, resets cannot happen.
4. **Single API instance only** until rate limiting is shared. Verify `TRUST_PROXY` on Render.
5. Decide email delivery of registration codes and of security notifications (reset requested, sign-in from new address); none exists, so nobody is told when credentials are reset except through the audit.
6. Backups (daily, tested restore) and monitoring/alerting for `operator_audit` activity are still outstanding project items.
7. Add a periodic cleanup of expired `operator_session` rows; consider forcing re-enrolment after a recovery-code sign-in.
8. Unsigned dashboard audit rows and the application's ability to write both an invitation and its audit row remain the documented trade-offs of D-071.
9. The frontend must be built to `PLATFORM_OPERATOR_FRONTEND_API_HANDOVER.md` (it is another team's work), including the new `code` on password change.
10. A second person should review the migrations and the signed-request code before merge.

## 5. Demo servers

Before this task the processes I had started were still listening: PID **11912** (`node dist/src/main.js`, port 3000) and PID **9488** (Next dev server, port 3001), both created on 2026-12-16 around 09:30 by my earlier launches. I stopped exactly those two. Afterwards neither PID existed
and `netstat` showed nothing listening on 3000 or 3001. No unrelated process was touched. Docker Desktop and the local PostgreSQL container, also started by me earlier, are still running (needed for the tests).

## 6. Exact test results (this machine)

| Check                                                                                                       | Result                                                                                 |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm openapi:check`, `pnpm client:check` | all pass                                                                               |
| `pnpm test:unit`                                                                                            | 611/611, 33 files                                                                      |
| `pnpm test:integration` (full, run 2)                                                                       | **1013/1013**, 33 files, 363 s                                                         |
| `pnpm test:integration` (full, run 1, before one fix)                                                       | 1012/1013: `schema-drift.test.ts` needed the new table's Kysely type; fixed and re-run |
| New: `operator-credential-reset.test.ts`                                                                    | 11/11                                                                                  |
| `operator-api.test.ts`                                                                                      | 36/36                                                                                  |
| `reports-performance.test.ts`                                                                               | alone 34.6 s pass; in-suite 48.7 s and 51.8 s, pass                                    |

## 7. Files and migrations changed

Migration `0015_operator_credential_reset` (up and down). New: `test/integration/operator-credential-reset.test.ts`, this document. Changed: `src/operator/commands.ts` (restricted `set-credentials`; `requestCredentialReset`, `approveCredentialReset`, `claimCredentialReset`; request payload and list for the new kind),
`scripts/operator.ts` (new commands), `src/modules/operator-api/operator-auth.service.ts` and `dto/operator-auth.dto.ts` (password change needs a code; shared factor check), `src/bootstrap.ts` (no-store hook), `src/platform/config/env.schema.ts` (key regularity check),
`src/platform/database/migrator.ts` and `db-types.ts`, `test/integration/operator-api.test.ts`, `migrations.test.ts`, `reports-performance.test.ts`, `src/platform/database/migrator.test.ts`, OpenAPI and the generated client, and `DECISION_LOG.md` (D-072), `OPERATOR_API.md`, `OPERATOR_RUNBOOK.md`,
`PLATFORM_OPERATOR_FRONTEND_API_HANDOVER.md`, `TEST_STRATEGY.md`.

## 8. Confirmations

- The frontend repository (`C:\Users\USER\Neo-lab-frontend`) was not modified (clean, at its earlier local commit `464610b`, never pushed).
- Nothing was pushed, merged, deployed, force-pushed or deleted; no branch or backup tag was removed; no GitHub setting was changed.
- Migrations were applied only to disposable local test databases.
