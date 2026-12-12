# Prompt 9, Group 1: Completion Report

Status: **implemented and verified locally; NOT committed, NOT pushed.** Defect F-1 was found, then fixed after your approval (see section 17); the fix is **uncommitted**. Sections 1 to 16 describe the original Group 1 work as first reported; where section 17 differs, **section 17 is current**.

## 1. Project and Prompt 9 Group 1 overview

Afro Food Inventory backend (NestJS/Fastify, PostgreSQL 17, Kysely, Vitest, pnpm). Prompt 9 Group 1 is the part of "Security, Privacy, Data Protection, Backup and Recovery" that does not need D-013 or D-018, as scoped in `docs/engineering/PROMPT_9_IMPLEMENTATION_PLAN.md` (approved). It is test-only for the application: **no production source file, migration or existing test was changed.**

## 2. Date and Git information

- Date: 2026-12-12
- Branch: `prompt-9/group-1-security`, created from `e2259ecdc7c7ccb656964519b67ffe6c41b98caf` (head of `release/main-promotion`).
- Commits made on this branch: **none** (COMPLETED = verified, not committed, by your rule). Commit hash: not applicable yet.
- PR #6 (`release/main-promotion` to `main`) was not touched, not merged, nothing pushed. No PR exists for this branch.

## 3. Tasks

| Task                                                        | Status                                                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| WS1 cost-redaction route tests                              | COMPLETED                                                               |
| WS1 security-header and CORS tests                          | COMPLETED                                                               |
| WS1 log-privacy tests                                       | COMPLETED (no log leak found)                                           |
| WS1 audit-metadata tests                                    | COMPLETED                                                               |
| WS1 tenant-isolation sweep                                  | COMPLETED, with defect F-1 pinned (section 11)                          |
| WS2 `.github/workflows/security.yml`                        | COMPLETED as a file; its GitHub run is NOT RUN                          |
| WS3 `PERMISSIONS_MATRIX.md` stale sentence corrected        | COMPLETED                                                               |
| WS3 `TEST_STRATEGY.md` and `HANDOFF.md` updated             | COMPLETED                                                               |
| WS3 new decision entry in `DECISION_LOG.md`                 | BLOCKED (D-P9-11: no IDs approved; duplicate D-067 not renumbered)      |
| WS4 `operator retention-report`                             | BLOCKED (D-P9-9 not approved). No retention deletion/erasure was built. |
| Cache-Control `no-store` on token-bearing responses         | BLOCKED (D-P9-3). Current behaviour is pinned by a test instead.        |
| Extend log redaction to email/phone/name/endpoint           | BLOCKED (D-P9-10). The log test shows no leak today.                    |
| Dependabot                                                  | NOT DONE, as instructed (D-P9-7)                                        |
| Make security workflow a required check / branch protection | NOT DONE, as instructed (D-P9-6)                                        |

## 4. Files

New (all untracked):

- `test/integration/cost-redaction-routes.test.ts` (6 tests)
- `test/integration/security-headers.test.ts` (8 tests)
- `test/integration/log-privacy.test.ts` (3 tests)
- `test/integration/audit-metadata.test.ts` (4 tests)
- `test/integration/tenant-sweep.test.ts` (14 tests)
- `.github/workflows/security.yml`
- `docs/engineering/PROMPT_9_IMPLEMENTATION_PLAN.md` (the approved plan, carried onto the branch unchanged)
- `docs/engineering/PROMPT_9_GROUP_1_COMPLETION_REPORT.md` (this file)

Modified: `docs/engineering/PERMISSIONS_MATRIX.md` (line 38), `docs/engineering/TEST_STRATEGY.md`, `docs/engineering/HANDOFF.md` (appended sections).
Not modified: `ci.yml`, anything under `src/`, `migrations/`, existing tests, GitHub settings.

## 5. Security tests and what each proves

- **cost-redaction-routes**: Owner and Manager get cost points on `GET /suppliers/cost-history`; an Attendant gets exactly `[]` with and without filters; another business's costs never appear. `GET /sync/pull` (full, `since=0`, delta) gives an Attendant no key from `COST_FIELD_NAMES`, while Owner/Manager keep cost fields. A detector probes 15 Attendant GET routes and fails on any cost-looking key not in a reviewed allow-list, and asserts all 15 were reached.
- **security-headers**: on public, authenticated, 401 and 404 responses, with docs off and on: HSTS (max-age 31536000, includeSubDomains), nosniff, `x-frame-options: SAMEORIGIN`, `referrer-policy: no-referrer`, COOP/CORP same-origin, no `x-powered-by`, no `server`, `x-request-id` present. CSP is sent when docs are off and absent when docs are on. CORS echoes only the configured origin, refuses others and `null`, preflight methods are exactly `GET, POST, PUT, PATCH, DELETE, OPTIONS`, no wildcard, and no origin configured means none allowed. The CSV export is `no-store`. Expected values were read from the running app first, then pinned.
- **log-privacy**: with the logger at debug, canary emails, phones, names, free text, a push endpoint, wrong and new passwords, access and refresh tokens and a reset code were pushed through registration, sign-in success/failure/lockout, refresh and reuse, invites, staff rename and reset, conflicts, validation and denial errors, suppliers, push, counts and logout. The captured log contains none of them, no bearer value, and request lines carry no query string. A real unmapped PostgreSQL error (permission denied, SQLSTATE 42501, raised by a parameterised query carrying a canary) was driven through the unhandled-error path: the log records it and contains the canary neither in the log nor in the response. Mutation check (temporary, reverted, `git status src` clean afterwards): putting an identifier into a failure log, or the query string into the request log, made the test fail.
- **audit-metadata**: an allow-list of metadata keys for each of the 26 audit actions. All 26 are triggered through the real API (a check fails if one is not). Each stored row uses only allowed keys, scalar values only, no value looks like an email or phone number (ids and ISO dates exempt) or equals a typed-in canary. The `AuditAction` type is read from source, so a new action fails until listed.
- **tenant-sweep**: see section 6.

## 6. Tenant isolation and cost-redaction results

Two businesses (A: NGN/Lagos, B: GBP/London), each Owner/Manager/Attendant, each seeded with categories, 4 products, supplier, PO, stock-ins with cost, sale, spoilage, adjustment, expired-stock approval, negative-stock flag, alert, push subscription, invite, reset code, awaiting and confirmed counts (at least 15 tables hold rows for each; asserted).

- Classification covers all 64 routes; the test fails on an unclassified or stale route and checks the public set equals the access metadata's public set.
- 19 list/report routes x 3 roles x 2 directions: no marker and no id of the other business. 8 by-id reads x 3 roles x 2 directions: never 200, no leak.
- 26 write routes x 3 roles x 2 directions, including B's ids, and B's business id inside request bodies: the other business's rows (per-table digest of every `business_id` table) are unchanged.
- Runtime database role: not superuser, not BYPASSRLS; in every table with a `business_id` column it sees no foreign rows, its UPDATE and DELETE of the other business touch 0 rows (or are refused), and with no business set it sees nothing. `login_identity` is not readable by the runtime role at all (by design).
- Result: all pass. **Isolation held in every case.** The one irregularity is F-1 (status code only).

## 7. Retention report

BLOCKED. Needs your approval of D-P9-9 (a read-only `operator retention-report`). Nothing was built for retention.

## 8. CI security workflow

`.github/workflows/security.yml` (new). Jobs `dependency-audit` (`pnpm install --frozen-lockfile`, `pnpm audit --prod --audit-level=high`, plus a non-blocking `--dev` report) and `secret-scan` (gitleaks over full history, `fetch-depth: 0`, `--redact`). Triggers: pull_request, push to main, workflow_dispatch, weekly Monday schedule. `permissions: contents: read`, no secrets, no `pull_request_target`. Actions are pinned to commit SHAs (checkout v4.2.2, pnpm/action-setup v4.1.0 as its peeled commit, setup-node v4.4.0), gitleaks is pinned by image digest. Both jobs are `continue-on-error: true` (report-only).

- Assumption to confirm: I made it report-only and created the file because you forbade only Dependabot and other behaviour changes; it adds a new check to PRs but cannot fail them.
- The gitleaks digest is the image my machine has under `zricethezav/gitleaks:latest`; I did not look up which release it is.
- **GitHub result: NOT RUN / UNVERIFIED.** It cannot run until pushed. Format of the YAML was checked with Prettier only; its commands were run locally (section 9).

## 9. Verification commands and actual results (this machine, 2026-12-12)

| Command                                                        | Result                                                                                                           |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`                                            | **FAILED**: one warning, `docs/engineering/PROMPT_9_IMPLEMENTATION_PLAN.md` (see below). Everything else passes. |
| `pnpm lint`                                                    | pass                                                                                                             |
| `pnpm typecheck`                                               | pass                                                                                                             |
| `pnpm build`                                                   | pass                                                                                                             |
| `node dist/scripts/generate-openapi.js --check`                | "openapi/openapi.json is up to date."                                                                            |
| `pnpm client:check`                                            | "clients/typescript/schema.d.ts is up to date."                                                                  |
| `pnpm test:unit`                                               | 32 files, 600 tests passed                                                                                       |
| `pnpm test:integration`                                        | 30 files, 960 tests passed                                                                                       |
| `docker build -t afro-inventory-backend:p9g1 .`                | exit 0                                                                                                           |
| `pnpm audit --prod --audit-level=high`                         | No known vulnerabilities found                                                                                   |
| `pnpm audit --dev --audit-level=high`                          | No known vulnerabilities found                                                                                   |
| gitleaks, full history (28 commits, pinned digest, `--redact`) | no leaks found                                                                                                   |
| gitleaks, working tree (`--no-git`)                            | no leaks found                                                                                                   |

The format failure: the plan document you approved is not Prettier-formatted. I did not rewrite it, because you said not to overwrite it. If it is committed as is, CI's format check would fail. Decision for you: run Prettier on it (whitespace only), or leave it out of the commit.

## 10. Test totals and regression

Unit 600 (unchanged from the baseline of 600). Integration 960 = 925 baseline + 35 new (6 + 8 + 3 + 4 + 14). Every previously existing test file ran and passed unchanged; none was edited, skipped or weakened.

## 11. Defects discovered

**F-1 (UNRESOLVED, awaiting your approval). Cross-business `PUT /suppliers/:id` and `PUT /purchase-orders/:id` return 500.**

- Evidence: business A called `PUT /suppliers/<id that belongs to B>` as Owner (and the same for a PO). Response: `500 {"code":"internal_error", ...}`. The log line: `new row violates row-level security policy (USING expression) for table "supplier"` (and `"purchase_order"`). Business B's rows were unchanged in the digest comparison, so **isolation holds**; only the status code is wrong, and an Owner or Manager can tell a foreign id exists (500) from a free id (204), which needs a guessed UUID. The Attendant gets 403 from the access rule first.
- Cause: the upsert for these two routes hits PostgreSQL error 42501, which `mapDatabaseError` does not map, so the filter treats it as unexpected.
- Proposed fix (not applied): map the row-level-security refusal on these two upserts to 404 (preferred, same as other by-id routes) or 409, with a test. Smallest change: in the supplier and purchase-order upsert, catch SQLSTATE 42501 and throw `ApiException('not_found')`.
- Test handling: the sweep pins exactly 500 (403 for Attendant) for these two routes only, with a comment, so a fix makes the test fail on purpose and the allowance must then be deleted. This is not a hidden failure; it is a documented known defect.

No other defect: the log-privacy test found **no** leak (PostgreSQL error detail is not logged in a way that exposes the canary parameter), the audit test found no personal data, the cost tests found no leak.

## 12. Observations, not defects

- No `Cache-Control` on JSON, including sign-in responses that carry tokens (pinned in the header test; D-P9-3).
- The audit `reason` on a returned count is stored in `count_review.return_reason`, not in audit metadata; the audit-metadata test confirms nothing typed by a user is in `audit_log`.
- The cost redaction interceptor is a name blocklist, so a new cost field with an unusual name would not be stripped; the gap detector shows today's Attendant routes have none unreviewed.

## 13. Decisions awaiting approval

D-P9-3 (Cache-Control), D-P9-6 (required check), D-P9-7 (Dependabot), D-P9-9 (retention report), D-P9-10 (log redaction), D-P9-11 (decision IDs and the duplicate D-067), the F-1 fix, and whether to format the plan document. D-013 and D-018 remain OPEN.

## 14. Deliberately not implemented

Retention deletion, personal-data erasure, backups, hosting, Dependabot, branch-protection changes, any production-code fix, any new decision ID.

## 15. Risks, limitations, unverified

- The security workflow has never run on GitHub (UNVERIFIED there).
- The in-memory rate limiter is per process (unchanged, out of scope).
- Header values describe the app itself; a reverse proxy may add or alter headers (unverified, not tested).
- The sweep covers every registered route but uses single-tenant request shapes; it cannot prove future routes are safe, only that they must be classified.

## 16. Recommended next steps

1. Review and decide F-1, then I fix it with a test in one small commit.
2. Decide the format question for the plan document.
3. Approve or change the proposed commit (shown in the terminal summary) so it can be committed, then pushed if you want a PR.
4. Decide D-P9-3, 6, 7, 9, 10, 11 to unblock the rest of Group 1.
5. Then Groups 2 and 3 on your instruction (not started).

## 17. Update after approval: F-1 fix and plan formatting (current status)

### 17.1 What is what

- **Original Group 1 work** (sections 1 to 16): five security test files, `security.yml`, three doc updates, the plan document. Planned as commit 1.
- **F-1 fix** (separate commit, planned as commit 2): `src/modules/inventory/inventory.service.ts` (a helper `foreignRowAsNotFound`, used only around the supplier and purchase-order upserts; it turns SQLSTATE 42501 into `ApiException('not_found')` and rethrows anything else), new `test/integration/cross-tenant-upsert.test.ts`, and a change to `tenant-sweep.test.ts` (it no longer pins 500; it expects 404 for Owner and Manager and 403 for Attendant). **Commit hash: none, not committed.** Note: commit 1 should contain the earlier pinned-500 version of `tenant-sweep.test.ts` so the two commits stay separate; I kept a copy of that version outside the repo (scratchpad `commit1	enant-sweep.test.ts`) and will reconstruct it at commit time if you approve.
- **Formatting-only change:** `docs/engineering/PROMPT_9_IMPLEMENTATION_PLAN.md` run through Prettier (260 changed lines, all whitespace and table padding; a comparison ignoring spaces and hyphens shows no other difference, 451 lines before and after). It belongs with commit 1 (the file is new on this branch).

### 17.2 F-1 verification

| Check                                                                                                                                                                                    | Result                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Interrupted stash recovered: `git stash list` empty, the fix present in `inventory.service.ts` (3 mentions of `foreignRowAsNotFound`), file identical to the copy I saved before testing | PASS                                                                                                                             |
| A. Without the fix (file temporarily set to the committed `HEAD` version, then restored and compared byte for byte), `cross-tenant-upsert.test.ts`                                       | PASS as a proof: it **fails** with `owner supplier: {"code":"internal_error", ...}: expected 500 to be 404` (1 failed, 1 passed) |
| B. With the fix, `cross-tenant-upsert.test.ts` and `tenant-sweep.test.ts`                                                                                                                | PASS: 2 files, 16 tests passed                                                                                                   |
| Owner and Manager get 404, Attendant 403, other business's rows unchanged, nothing created under that id in the caller's business, own-business create/update still 204                  | PASS (asserted by those tests)                                                                                                   |
| RLS policies unchanged                                                                                                                                                                   | PASS by inspection: no migration or SQL file is in the diff; only `inventory.service.ts` changed under `src/`                    |
| Fix is limited to the intended error                                                                                                                                                     | PASS by inspection: only 42501, only the two upsert statements; other errors are rethrown                                        |

### 17.3 Full verification after the fix (this machine, 2026-12-12)

| Command                                                                 | Result                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`                                                     | PASS (the plan document now conforms)                                                                                                                                                                                                                    |
| `pnpm lint`, `pnpm typecheck`, `pnpm build`                             | PASS                                                                                                                                                                                                                                                     |
| `node dist/scripts/generate-openapi.js --check`, `pnpm client:check`    | PASS (both "up to date")                                                                                                                                                                                                                                 |
| `pnpm test:unit`                                                        | PASS: 32 files, 600 tests                                                                                                                                                                                                                                |
| `pnpm test:integration`, first attempt, run right after the other gates | **FAIL**: 2 failed, 960 passed. `reports-performance.test.ts` ("uses the report indexes on a 300k-event history") hit its 300 s timeout, and `sync.test.ts` "voids the sale and adjusts the count by appending events" failed with `expected 6 to be 7`. |
| The same two files alone                                                | PASS: 2 files, 43 tests                                                                                                                                                                                                                                  |
| `pnpm test:integration`, second full run with nothing else running      | PASS: 31 files, 962 tests (925 baseline + 35 Group 1 + 2 F-1)                                                                                                                                                                                            |
| `docker build`                                                          | first attempt exit 1 (output was lost when the command was moved to the background, cause **UNVERIFIED**); rerun on its own: PASS, exit 0                                                                                                                |
| `pnpm audit --prod` and `--dev`                                         | NOT RUN on the final tree (they passed earlier in the day before the F-1 change; only `src/modules/inventory/inventory.service.ts` and tests changed, no dependencies)                                                                                   |
| gitleaks (history and working tree)                                     | NOT RUN on the final tree (passed earlier; its re-run was declined)                                                                                                                                                                                      |

The two failures in the first attempt did not reproduce. The timeout is consistent with machine load while a 300 000-event test shares the database server; `expected 6 to be 7` was not diagnosed and is **UNVERIFIED as flaky**. It passed in isolation and in the second full run, and the first attempt's tree is the same tree as the one that passed, but I cannot rule out an intermittent test. Worth watching on CI.

### 17.4 Test totals

Unit 600. Integration 962 in 31 files. Previously existing tests were not edited, skipped or weakened.

### 17.5 Unresolved decisions and limitations (unchanged)

D-P9-3, D-P9-6, D-P9-7, D-P9-9 (retention report, BLOCKED), D-P9-10, D-P9-11 (decision IDs; duplicate D-067 not renumbered). D-013 and D-018 remain OPEN. Costing behaviour was not changed. The Monday to Sunday business week is not assumed. `security.yml` has never run on GitHub: **NOT RUN / UNVERIFIED**; no GitHub CI result is claimed for any of this work.

### 17.6 Commits (local only, NOT pushed)

- Commit 1, Prompt 9 Group 1: `e7d5c21f329ddfa1a7fa48d302920ff141d1921b`
- Commit 2, F-1 fix: `a00f8c502ce50774fc1380dea33f840c21784d7d`
- Branch `prompt-9/group-1-security`, two commits ahead of `release/main-promotion` (`e2259ec`). Nothing pushed, no PR opened, no GitHub setting changed.
- The text of this report in commit 1 predates these hashes; adding them left this file modified and uncommitted.
