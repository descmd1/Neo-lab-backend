# Prompt 9, Group 1: implementation plan (security tests, CI security, documentation fix, retention design)

Status: **PLAN ONLY. Nothing in this document has been implemented.** No code, workflow, migration, database or existing document was changed to produce it. This file is the only new file and it is not committed.

Date prepared: 2026-12-12. Prepared on branch `release/main-promotion` at commit `e2259ec`.

How to read the labels:

- **[VERIFIED]** I read the file, ran the command, or saw the output myself during this planning task or the earlier assessment.
- **[PROPOSED]** A change I recommend. Not built.
- **[ASSUMPTION]** Something I believe but have not confirmed.
- **[OPEN]** A question only you can answer.

No test results are claimed anywhere in this document, because no proposed test has been written or run.

---

## 0. Corrections to my earlier assessment

I found three statements in my earlier Prompt 9 assessment that were wrong or too strong. Please read these first.

1. **`GET /sync/pull` is partly covered already.** [VERIFIED] `test/integration/sync.test.ts` lines 402 and 635 check that an Attendant's pull has no `costPerBaseMinor` and no `valueMinor`. What is **not** covered: the purchase-order line field `expectedCostPerUnitMinor`, `lastCostPerBaseMinor`, and any other cost field. So the gap is "partial", not "none".
2. **`GET /suppliers/cost-history` has no direct test.** [VERIFIED] It appears only in the route tables of `rbac.test.ts` (as "authenticated") and `openapi.test.ts`. The code at `inventory.service.ts:2062` returns an empty list for roles without `cost.view`, so the control exists in code but has no test proving it.
3. **The assessment file I saved is outside the repository.** [VERIFIED] I said it was in the repository root. It is at `C:\Users\USER\Neo-lab-backend-prompt9-assessment.md`, the folder above the repository, so git does not see it.

---

## 1. Git state and branch strategy

### 1.1 Current state [VERIFIED]

| Item                            | Value                                                   |
| ------------------------------- | ------------------------------------------------------- |
| Current branch                  | `release/main-promotion`                                |
| Latest commit                   | `e2259ec Merge origin/main into release/main-promotion` |
| Working tree                    | clean before this document was created                  |
| `origin/release/main-promotion` | `e2259ec` (same)                                        |
| PR #6 head ref on GitHub        | `refs/pull/6/head` = `e2259ec`                          |
| `origin/main`                   | `404a45b` (not moved when last checked)                 |

### 1.2 Recommended branch strategy [PROPOSED]

Do not create or switch any branch until you approve. When approved:

1. Create **`prompt-9/group-1-security`** from `e2259ec` (the current PR #6 head).
   - Reason: the code Prompt 9 tests (reports, costing, count review, alerts, expired-stock) exists only on this commit. `main` does not have it yet, so branching from `main` would give a branch that cannot test those routes.
2. **Never commit to or push `release/main-promotion`** while PR #6 is open. A new branch does not change PR #6.
3. Open the Group 1 pull request as a **stacked PR**: base = `release/main-promotion`, compare = `prompt-9/group-1-security`. Its diff then shows only Prompt 9 changes.
4. When PR #6 is merged, retarget the Group 1 PR to `main`.
   - If PR #6 is merged with a **merge commit** (my recommendation), the Group 1 branch is still a descendant and nothing has to be rewritten.
   - If PR #6 is **squash-merged**, the Group 1 branch would then carry PR #6's old commits and need a rebase onto `main`. That rewrites only the new Group 1 branch, never PR #6. [OPEN] decision D-P9-1 below: which merge method will you use for PR #6?
5. No push to `main`, no force-push, no deploy, in any case.
6. Commits use the identity `Agholor David <agholordavid19@gmail.com>` with no Claude wording, and the author, committer and message are checked before each commit.

### 1.3 Alternatives I considered

| Option                                           | Verdict                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Wait for PR #6 to merge, then branch from `main` | Safest for history, but blocks all progress. Recommended only if you prefer zero stacking. |
| Stacked branch from `e2259ec`                    | Recommended.                                                                               |
| Commit onto `release/main-promotion`             | Rejected: it modifies PR #6.                                                               |

---

## 2. Workstream 1: security test coverage

All items in this workstream are **new tests**. They are designed so that no production code needs to change. If a test exposes a real defect, I will **stop and report it** instead of fixing it, because the fix would be a code change you have not approved.

### 2.1 Cost redaction tests

**Facts [VERIFIED]**

- `src/modules/auth/cost-redaction.interceptor.ts` strips any property whose **name** is in `COST_FIELD_NAMES` from responses to roles without `cost.view`. It is registered globally in `auth.module.ts:27`.
- It is a **name blocklist**. A new cost-bearing field with a name not in the list would **not** be stripped. Examples of names that are not in the list today: `grossMarginMinor`, `costOfGoodsSoldMinor`, `uncostedSalesMinor`, `coverageBps`, `costedSalesMinor`. Those appear only on report routes, which Attendants cannot reach (403), so there is no leak today. A future route that reused those names for an Attendant-visible response would leak.
- `stripPull` (`inventory.service.ts:2190`) removes `valueMinor`, `lastCostPerBaseMinor`, `costPerBaseMinor`, `expectedCostPerUnitMinor` explicitly.
- `GET /suppliers/cost-history` returns `[]` for roles without `cost.view` (`inventory.service.ts:2067`).
- CSV downloads are not walked by the interceptor; they are protected by the 403 on the route (tested in `reports.test.ts`).

**Proposed new file: `test/integration/cost-redaction-routes.test.ts`** [PROPOSED]

| Test                                 | What it proves                                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| cost-history, Owner and Manager      | A shop with two deliveries at known costs returns points with cost; filters by `productId` and `supplierId` work                                                                                                                                                                                                     |
| cost-history, Attendant              | HTTP 200 and exactly `[]`, with and without filters; the raw body contains none of `cost`, `Minor`                                                                                                                                                                                                                   |
| cost-history, other business         | Owner of business B cannot see A's points, including by passing A's product id                                                                                                                                                                                                                                       |
| sync/pull, full and delta, Attendant | A rich fixture (stock-in with cost, a product with a default cost, a purchase order with expected cost, a supplier) produces **no key in `COST_FIELD_NAMES`** anywhere in the JSON, found by a recursive key walk, for both `GET /sync/pull` and `GET /sync/pull?since=…`                                            |
| sync/pull, Owner and Manager         | The same fixture **does** contain the cost fields (so the test cannot pass by the fixture being empty)                                                                                                                                                                                                               |
| Blocklist-gap detector               | As an Attendant, call every GET route that is not 403 for that role against the rich fixture, and fail if any response key matches `/cost\|margin\|profit\|valuation\|value\|worth/i` and is not on a short, reviewed allowlist. This catches a cost field with a new name that the interceptor does not know about. |

**Files affected**

| File                                             | Change                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `test/integration/cost-redaction-routes.test.ts` | new                                                                                                          |
| `test/support/`                                  | possibly one small shared helper (`walkKeys`) if two test files need it; otherwise kept inside the test file |
| `src/modules/auth/cost-redaction.test.ts`        | unchanged (already unit-tests `stripCostFields`)                                                             |
| `test/integration/sync.test.ts`                  | unchanged (its two existing cost assertions stay)                                                            |

[ASSUMPTION] The gap detector may need a small allowlist for harmless keys such as a field legitimately named `valueMinor` on Owner-only routes (they are 403 for Attendants, so they would never be called). I will find out only when it is run.

### 2.2 Two-business tenant-isolation sweep

**Facts [VERIFIED]**

- Row-level security is forced on 29 tenant tables and checked in `migrations.test.ts`. `isolation.test.ts` (13 tests) checks the identity side, and also direct SQL as the runtime role.
- Isolation is also tested feature by feature (`catalogue`, `stock-control`, `count-review`, `alerts`, `reports`, `costing`, `sync`, `expired-stock`, `staff`).
- `test/support/routes.ts` already discovers every route from the running app, and `rbac.test.ts` has an access table of 64 routes (counted in `EXPECTED_ACCESS`) that fails if a route is not listed. There is **no** generic sweep that calls each route with another business's ids.

**Proposed new file: `test/integration/tenant-sweep.test.ts`** [PROPOSED]

Design:

1. Build **two businesses (A and B)** in different currencies and time zones (for example NGN/Lagos and GBP/London), each with an Owner, Manager and Attendant, and the **same seed data shape**: products with units, stock-ins with cost, sales, a spoilage, an adjustment, a count review awaiting confirmation, a confirmed count, a supplier, a purchase order, an alert, a push subscription, a staff invite, a reset code, an expired-stock approval. Every name and id in B carries a unique marker string (for example `B-MARKER-…`).
2. Use route discovery to list every route. Each route is placed in a **classification table** with one of:
   - `public` (login, register, accept-invite, refresh, logout, reset, health): excluded, with a reason.
   - `list` (no ids): call as A's Owner; the response text must **not** contain any B marker or B id.
   - `by-id` (path parameter that names a business-owned object): call as A's Owner with **B's id**; expect 404 (or the route's documented refusal), never 200, and the body must contain no B marker.
   - `write` (POST, PUT, PATCH, DELETE): call as A's Owner with B's id; then a hash of B's rows (read with the owner database client under B's business setting) must be **unchanged**.
   - `own-only` (routes that only act on the caller, such as `/me`): called as A, must return A only.
3. A **completeness test**: the sweep fails if a discovered route has no classification, so a new route cannot be added without deciding how it is swept. This is the same mechanism `rbac.test.ts` already uses.
4. Repeat the by-id calls as A's **Manager and Attendant** for the routes they may call, so isolation is not only tested for the Owner role.
5. A final check as the runtime database role: a query with A's business setting returns zero B rows for every table that has a `business_id` column (read from `information_schema`, so new tables are included automatically).

Estimated size: the largest item in Group 1 (about 64 routes, each needing a classification and a fixture).

| File                                    | Change                                                                        |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| `test/integration/tenant-sweep.test.ts` | new                                                                           |
| `test/support/routes.ts`                | unchanged (used as is)                                                        |
| `test/support/api.ts`                   | unchanged unless a seeding helper is needed (then a small addition, reviewed) |

### 2.3 HTTP security headers (including HSTS)

**Facts [VERIFIED]**

- `bootstrap.ts:53` registers `@fastify/helmet` with default options (the content security policy is switched off only when API docs are enabled).
- The only header test today is `src/platform/http/app.test.ts:84`, which asserts `x-content-type-options: nosniff`, no `x-powered-by`, and no CORS header for an unknown origin.
- `Cache-Control` is set only on the product photo (`private, no-cache`) and the CSV export (`no-store`). JSON responses, including sign-in and token responses and cost data, carry **no** `Cache-Control`.
- HSTS only has an effect when the browser reached the API over HTTPS. Behind a proxy that terminates TLS, helmet still sends the header on every response. [ASSUMPTION] I believe helmet's defaults include `Strict-Transport-Security` with a one-year `max-age` and `includeSubDomains`; I have not run a request to confirm the exact values, so the test will assert what the running app actually sends, and the value will be reviewed rather than assumed.

**Proposed new file: `test/integration/security-headers.test.ts`** (uses the real app) [PROPOSED]

| Test                                                                                    | Assertion                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Header set on four response kinds: `/health`, an authenticated JSON route, a 401, a 404 | `strict-transport-security` present with `max-age` at least 15 552 000 s (180 days); `x-content-type-options: nosniff`; `x-frame-options` present; `referrer-policy` present; `content-security-policy` present when docs are disabled; no `x-powered-by`; no framework or version string in any header |
| Docs enabled vs disabled                                                                | CSP is relaxed only when `ENABLE_API_DOCS=true`; with docs disabled (production default) CSP is on                                                                                                                                                                                                      |
| CORS                                                                                    | allowed origin is echoed once; a disallowed origin gets no `access-control-allow-origin`; preflight allows only the listed methods; `x-request-id` is exposed                                                                                                                                           |
| Production-like config                                                                  | `startApi` with `APP_ENV=staging` style settings does not enable docs and keeps CSP                                                                                                                                                                                                                     |
| Cache headers (see D-P9-3)                                                              | If you approve the change: sign-in, refresh, register, invite acceptance and reset responses carry `Cache-Control: no-store`. If you do not approve, the test instead **documents the current behaviour** (no `Cache-Control`) so a later change is deliberate.                                         |

| File                                        | Change                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `test/integration/security-headers.test.ts` | new                                                                                               |
| `src/platform/http/app.test.ts`             | unchanged (stays as the no-database smoke test)                                                   |
| `src/bootstrap.ts`                          | **only if** you approve D-P9-3 (add `no-store` to token-bearing and authenticated JSON responses) |

### 2.4 Personal information must not reach application logs

**Facts [VERIFIED]**

- `src/platform/logging/logger.ts` redacts `authorization`, cookies, and fields named `password`, `password_hash`, `passwordHash`, `token`, `refreshToken`, `accessToken`, `databaseUrl`, `DATABASE_URL`. It does **not** redact `email`, `phone`, `displayName`, `name`, or push `endpoint`.
- Request logging (`bootstrap.ts:75`) logs method, path **without the query string**, status and duration only.
- I read every log call in `src` (about 15). The calls I read log event names, delivery ids, business ids, error class names, and the sign-in failure reason. None writes an email, phone or name. `auth.service.ts:199` states this on purpose.
- **One path needs a test, not an assumption:** `all-exceptions.filter.ts:74` runs `request.log.error({ err: exception }, 'unhandled error')`. [ASSUMPTION] For a PostgreSQL error, the error object can carry a `detail` field such as `Key (email)=(someone@example.com) already exists`. If pino's error serializer includes that field, personal data would reach the log. I have **not** confirmed this; the test below is how we find out.

**Proposed new file: `test/integration/log-privacy.test.ts`** [PROPOSED]

Uses the `logger` option that `createApp` already accepts (`bootstrap.ts` comment: "tests capture output") through the `build` option of `startApi`, to write every log line into memory.

1. Use unique canary values: an email, a phone, a display name, a supplier phone, a push endpoint URL, a free-text reason, a password.
2. Drive them through: registration, sign-in success, sign-in failures (wrong password, unknown account, lockout), invite creation and acceptance, reset-code issue and use, staff create and rename, supplier create, push subscription register and revoke, a count return with a reason, a validation failure that submits the canaries, and a **duplicate email conflict**.
3. Provoke an **unexpected 500 that carries a database error** (using a small throwaway route registered only inside the test, as `app.test.ts` already does) so the `unhandled error` path with `err` is exercised, including a unique-violation error whose `detail` names a canary.
4. Assert that **no captured log line contains any canary**, and that no line contains an `authorization` header value, a refresh token or a reset code.
5. Run at log level `info` (the default). I will not run at `debug` because `env.schema.ts` forbids it in staging and production.

Outcomes:

- If everything passes, the test stays as a regression guard.
- If the `err.detail` path leaks, that is a **real finding**. I will report it and propose a fix for your approval (for example, a pino error serializer that drops `detail`, `where`, `constraint` values and `query`), plus extending the redaction list to `*.email`, `*.phone`, `*.displayName`, `*.endpoint` as defence in depth.

| File                                                                           | Change                                                                            |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `test/integration/log-privacy.test.ts`                                         | new                                                                               |
| `src/platform/logging/logger.test.ts`                                          | unchanged; one extra case only if the redaction list is extended (needs approval) |
| `src/platform/logging/logger.ts`, `src/platform/http/all-exceptions.filter.ts` | **only if** the test finds a leak and you approve the fix                         |

### 2.5 Audit metadata review

**Facts [VERIFIED]** (I read the `metadata:` argument of the audit calls in `access.guard.ts`, `inventory.service.ts`, `invite.service.ts`, `onboarding.service.ts`, `session.service.ts`, `staff.service.ts`, `staff-support.ts`, `alerts.service.ts`, `push-subscriptions.service.ts`, `reports.service.ts`.)

| Observation                                        | Detail                                                                                                                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Metadata is ids, enums, booleans, counts and dates | for example `inviteId`, `role`, `reviewId`, `deviceId`, `eventType`, `fromRole`, `toRole`, `renamed` (a boolean, not the name), report `kind/from/to`                                                                           |
| No email, phone or display name found in metadata  | in the calls listed above                                                                                                                                                                                                       |
| One free-text field                                | `inventory.service.ts:1429`: the reason typed by a Manager when returning a count (up to 500 characters). It could contain a person's name by accident.                                                                         |
| Indirect personal link                             | `audit_log.actor_user_id` and `target_user_id` point to `app_user`, which holds the person's name, email and phone. Anonymising `app_user` later (a D-013 option) would keep the audit trail attributable only by an opaque id. |
| Operator tables                                    | `operator_audit.reason` and `operator_request.owner_email` hold free text and an email. They are not reachable from the application and are operator-only.                                                                      |
| Not reviewed                                       | the audit calls in `src/operator/commands.ts` beyond a quick look; `alerts.job`; and any call added after this date                                                                                                             |

**Proposed new file: `test/integration/audit-metadata.test.ts`** [PROPOSED]

1. A per-action **allow-list of metadata keys** (about 36 actions; the `AuditAction` type in `audit.service.ts` is the source list).
2. Trigger each action through the API, read the `audit_log` row as the schema owner, and assert: the key set is within the allow-list; no value matches an email or phone pattern; no value equals a canary used in the scenario (name, email, phone).
3. A completeness check that fails when a new action is added to the `AuditAction` type without an allow-list entry, forcing a review each time.
4. The count-return `reason` is allow-listed **with a comment** that it is free text (see D-P9-5).

| File                                      | Change                                   |
| ----------------------------------------- | ---------------------------------------- |
| `test/integration/audit-metadata.test.ts` | new                                      |
| `src/modules/auth/audit.service.ts`       | unchanged (the type is read, not edited) |

### 2.6 Impact on existing suites

- No existing test is edited or weakened.
- Existing suites that will be re-run unchanged as the regression gate: `rbac.test.ts`, `isolation.test.ts`, `sync.test.ts`, `sessions.test.ts`, `auth.test.ts`, `operator.test.ts`, `cost-redaction.test.ts`, `reports.test.ts`, `costing.test.ts`, `count-review.test.ts`, and the unit suites.
- Four new integration files are added: `cost-redaction-routes`, `tenant-sweep`, `security-headers`, `log-privacy`, plus `audit-metadata` (five in total).
- [ASSUMPTION] The integration suite runs in about 5 to 6 minutes today; the sweep and the log test will add some time. I will measure it.

---

## 3. Workstream 2: CI security (proposal only; `ci.yml` is not edited)

### 3.1 Facts [VERIFIED]

- There is one workflow, `.github/workflows/ci.yml`. It runs on push to `main` and `staging` and on every pull request, with `permissions: contents: read`. It has no deploy step and uses no repository secrets (the database password in it is a throwaway value for the CI service container).
- It does not run a dependency audit or a secret scan.
- Manual runs on 2026-12-12: `pnpm audit --prod` reported no known vulnerabilities, and gitleaks over all 28 commits reported no leaks.

### 3.2 Proposal [PROPOSED]

Add a **separate** workflow file `.github/workflows/security.yml` instead of editing `ci.yml`.

| Job                | Command                                                                      | Notes                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `dependency-audit` | `pnpm install --frozen-lockfile` then `pnpm audit --prod --audit-level=high` | Fails on high or critical in production dependencies. A second, non-blocking step reports `--dev` findings. |
| `secret-scan`      | gitleaks over the full history (`fetch-depth: 0`) with `--redact`            | Run the binary or the container pinned to a version or digest rather than a floating `latest`.              |

Triggers: `pull_request`, `push` to `main`, `workflow_dispatch`, and a **weekly schedule** (new vulnerabilities appear without any code change).

### 3.3 How to avoid leaking secrets in CI logs [PROPOSED]

- `--redact` on gitleaks, so a finding prints the rule and file but not the secret value.
- No `--verbose` and no `set -x` in any step; do not echo environment variables.
- `permissions: contents: read` only. No secrets are passed to these jobs, so there is nothing for them to leak.
- Never use `pull_request_target` (it would give fork code access to secrets).
- Pin third-party actions to a full commit SHA, not a movable tag.
- Do not upload a SARIF or artifact file that contains unredacted matches.
- `pnpm audit` prints package names and advisory ids only.

### 3.4 Introducing it without destabilising PR #6 [PROPOSED]

- The new file lives only on the new Prompt 9 branch. PR #6's branch and its workflow files are not touched, so PR #6's CI result cannot change.
- When the stacked Group 1 PR is opened, the new workflow runs on that PR only.
- Start the two jobs in **report-only mode** (`continue-on-error: true`) for the first run, read the result, then switch them to blocking in a later commit.
- Making them a **required check** needs a branch-protection change in GitHub. I will not do that; it is yours to decide and set (D-P9-6).

### 3.5 Open points

- [ASSUMPTION] The licence terms of the gitleaks GitHub Action may require a licence key for organisation-owned repositories. The repository owner appears to be a personal account, but I have not confirmed this, so I propose running the pinned container instead, which does not depend on that.
- [OPEN] A `.github/dependabot.yml` file would create update pull requests automatically. That is a repository-behaviour change, so I will not add it unless you approve (D-P9-7).
- [OPEN] A `.gitleaks.toml` allowlist for `.env.example` only if the scan flags it; today it did not.

| File                             | Change                     |
| -------------------------------- | -------------------------- |
| `.github/workflows/security.yml` | new (Prompt 9 branch only) |
| `.github/workflows/ci.yml`       | unchanged                  |
| `.gitleaks.toml`                 | only if needed             |
| `.github/dependabot.yml`         | only if you approve D-P9-7 |

---

## 4. Workstream 3: documentation correction

**Exact stale statement [VERIFIED]** in `docs/engineering/PERMISSIONS_MATRIX.md`, line 38 (the second bullet under "Notes:"):

> Only the staff routes were first enforced end to end. The other permissions are defined and unit-tested, and will be enforced and tested end to end when their routes are built.

**Why it is stale:** every route now declares an access rule, and `test/integration/rbac.test.ts` has an access-table row for each route (64 rows at the time of counting) and fails if a route is missing. This was true of the later prompts too, and the sentence still describes the Prompt 3 situation.

**Proposed replacement** [PROPOSED] (not applied):

> Every route declares its access rule, and `test/integration/rbac.test.ts` checks each route against each role; the test fails if a route is added without a row. The staff routes were the first to be enforced end to end (Prompt 3); the other routes were added and tested as they were built.

[VERIFIED] I counted 64 route rows in `EXPECTED_ACCESS` on `release/main-promotion`. My earlier figure of "129" was wrong: it counted the lines of both tables in that file. The proposed sentence avoids quoting a number so it cannot go stale again.

**Other documentation to update with Group 1** (only when Group 1 is implemented and approved): `TEST_STRATEGY.md` (new suites), `DECISION_LOG.md` (a Prompt 9 entry with a **new** ID chosen after your D-067 decision), `HANDOFF.md`, and `REQUIREMENTS_TRACEABILITY.md` (BE-21 status stays "partial").

---

## 5. Workstream 4: retention-cleanup design (design only)

### 5.1 Tables [VERIFIED from the migrations and `db-types.ts`]

| Data                                 | Table (migration)                                                              | Time columns                                               | Who can delete today                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Refresh tokens                       | `refresh_token` (0003); links to `auth_session` by `(business_id, session_id)` | `created_at`, `expires_at`, `used_at`                      | the runtime role has DELETE (not revoked in `migrator.ts`)                                                 |
| Sessions                             | `auth_session` (0003)                                                          | `created_at`, `expires_at`, `revoked_at`, `revoked_reason` | runtime role has DELETE; referenced by `refresh_token`                                                     |
| Password reset codes                 | `password_reset` (0003)                                                        | `created_at`, `expires_at`, `used_at`                      | runtime role has DELETE                                                                                    |
| Staff invitations                    | `invite` (0003)                                                                | `created_at`, `expires_at`, `accepted_at`, `revoked_at`    | runtime role has DELETE                                                                                    |
| Registration codes (operator-issued) | `registration_invite` (0004), holds `bound_email`                              | `created_at`, `expires_at`, `revoked_at`, `used_at`        | **not** by the application: it only has SELECT on some columns and UPDATE on `used_at`, `used_business_id` |
| Business audit records               | `audit_log` (0003)                                                             | `created_at`                                               | **nobody** through the application: UPDATE, DELETE, TRUNCATE are revoked and a trigger refuses them        |
| Operator audit records               | `operator_audit` (0004, extended 0006)                                         | `created_at`; rows are signed                              | not reachable by the application                                                                           |
| Operator recovery requests           | `operator_request` (0006), holds `owner_email`                                 | `created_at`, `expires_at`                                 | not reachable by the application                                                                           |
| Idempotency receipts                 | `mutation_receipt` (0005): key, kind, user id                                  | `created_at`                                               | runtime role has DELETE; holds no personal data, but grows without bound                                   |
| Stock events                         | `stock_event`                                                                  | n/a                                                        | **nobody**: append-only by trigger and privilege                                                           |

### 5.2 Why "just delete old rows" is not safe for tokens [VERIFIED]

- `session.service.ts` detects refresh-token **reuse** by finding the token row and seeing that `used_at` is set; a deleted row would be reported as "invalid" instead of "reuse", and the theft response (revoking the session) would not run. So a used token must be kept at least as long as its session could still be attacked, that is, until the session itself has expired or been revoked.
- `refresh_token` has a foreign key to `auth_session`, so tokens must be removed before their sessions.

### 5.3 Proposed design [PROPOSED]

**Phase A: read-only report (can be built in Group 1, deletes nothing).**

- A new operator command, for example `operator retention-report --refresh-grace-days N --reset-grace-days N --invite-grace-days N`, that **counts** rows that would be eligible, per table, and prints counts only (no ids, no emails).
- Every period is a **required command-line argument with no default**, so no retention period is assumed anywhere in the code.
- It runs with the schema-owner connection used by the other operator commands and is itself written to `operator_audit` like the others.
- Test: a fixture with rows on both sides of each boundary and a fake clock; the report counts exactly the eligible ones; a test asserts the table row counts are identical before and after.

**Phase B: actual cleanup of credential artifacts (not in Group 1; needs your approval).**

- Eligible rows: tokens whose session has been expired or revoked for longer than the grace period; used or expired reset codes; accepted, revoked or expired invitations; all older than a grace period **you approve**.
- Delete tokens, then sessions, in one transaction per business, through the existing `withBusiness` so row-level security applies.
- Run from the existing scheduled worker pattern (`worker.ts`, `alerts-scheduler.ts`, `alerts.job.ts` already iterate every business). Default state **off**; a `dry-run` mode that logs counts only; `delete` only when you switch it on.
- Never touches `stock_event`, `audit_log`, `operator_audit`, `alert`, `push_notice`, `push_delivery*`, or `expired_stock_approval` (the runtime role cannot anyway).
- `registration_invite` and `operator_request` cleanup would need an **operator** command, because the application role cannot touch them.

**Phase C: anything touching business records, audit records, personal fields, or idempotency receipts.** This is **D-013 territory** and needs your decision first.

### 5.4 What is independent of D-013 and what is not

| Item                                                                  | Independent of D-013?                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase A report (counts only, no deletion, no default period)          | **Yes**, it does not delete or decide anything                                                                                                                                                                                                                                                                  |
| Phase B cleanup of expired tokens, sessions, reset codes, invitations | **Probably**, because these are security artifacts and not business records. **But** D-013 as written says "no purge job will be implemented", and Phase B is a purge job. I will treat it as outside D-013 **only if you say so explicitly**, and the grace periods are values only you can set. [OPEN] D-P9-8 |
| `mutation_receipt` pruning                                            | Not independent in my view: removing a receipt lets an old retried request run a second time, so the idempotency window is a policy choice. [OPEN]                                                                                                                                                              |
| `audit_log`, `operator_audit` retention                               | **Needs D-013** (and a way to keep the signature chain valid for `operator_audit`)                                                                                                                                                                                                                              |
| Staff or supplier personal-data anonymisation or erasure              | **Needs D-013**                                                                                                                                                                                                                                                                                                 |
| `stock_event` and other business records                              | **Needs D-013**, and the append-only protections stay unless you decide otherwise                                                                                                                                                                                                                               |

### 5.5 Immutable-event protection

Nothing in Phases A or B weakens any trigger, revoke or constraint. No migration is proposed in Group 1. Phase B uses privileges the runtime role already has. A change to those privileges or triggers would be a separate, explicitly approved step.

| File                                                                                   | Change                                              |
| -------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `src/operator/commands.ts`, `scripts/operator.ts`                                      | Phase A: add `retention-report` command (read-only) |
| `src/operator/retention-report.test.ts` or `test/integration/retention-report.test.ts` | Phase A test                                        |
| `docs/engineering/OPERATOR_RUNBOOK.md`                                                 | Phase A: one new command row                        |
| `src/modules/retention/*`, `src/worker.ts`, `src/platform/config/env.schema.ts`        | Phase B only, after approval                        |

---

## 6. Dependencies

- PR #6 merged, or the stacked-PR approach (section 1.2).
- No new npm packages are planned. [ASSUMPTION] gitleaks runs from a container image, not an npm package.
- A running Docker daemon and PostgreSQL on port 54329 for the integration tests (as today).
- Decisions in section 9 before the items that depend on them.
- No migration, no database change and no D-013 or D-018 decision is needed for Phase A or workstreams 1, 2 and 3.

---

## 7. Risks

| Risk                                                                                | Mitigation                                                                                                             |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| A new test finds a real defect (log leak, a missed cost field, a cross-tenant read) | Stop and report it with evidence; do not change production code without approval                                       |
| The tenant sweep is large and could be flaky                                        | One shared fixture built once per file; deterministic ids and a fake clock; the completeness check keeps it honest     |
| False positives in the cost-gap detector                                            | A small reviewed allowlist, each entry with a reason                                                                   |
| `security.yml` fails on an advisory that appears later                              | Report-only first; weekly schedule so it is noticed early; blocking only after you decide                              |
| Stacked PR confusion                                                                | State in the PR description that it is stacked on PR #6 and must not be merged before it                               |
| Test time grows                                                                     | Measure it; keep the sweep read-mostly                                                                                 |
| A header change (`no-store`) alters client caching behaviour                        | Offered only as a decision (D-P9-3) with the front-end owner informed; not done silently                               |
| Group 1 does not make the system safe to hold real personal data                    | True: export, erasure, backups and hosting are still missing (Groups 2 and 3). Group 1 only adds proof and guardrails. |

---

## 8. Implementation sequence (if approved)

Effort is a rough planning estimate in working days. [ASSUMPTION] It is my own estimate and has not been checked against how long the suites really take.

| Step | Work                                                                                                                                        | Depends on                        | Est.     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | -------- |
| 0    | Approve this plan and decisions D-P9-1 to D-P9-4; create the Prompt 9 branch                                                                | you                               | 0        |
| 1    | `cost-redaction-routes.test.ts` (cost-history, pull, gap detector)                                                                          | 0                                 | 0.5      |
| 2    | `security-headers.test.ts`                                                                                                                  | 0 (and D-P9-3 for the cache rule) | 0.5      |
| 3    | `log-privacy.test.ts`; stop and report if it finds a leak                                                                                   | 0                                 | 0.5 to 1 |
| 4    | `audit-metadata.test.ts`                                                                                                                    | 0                                 | 0.5      |
| 5    | `tenant-sweep.test.ts`                                                                                                                      | 0                                 | 1.5 to 2 |
| 6    | `retention-report` operator command and test (Phase A)                                                                                      | D-P9-8 only for Phase B, not A    | 0.5 to 1 |
| 7    | `security.yml` (report-only), run on the stacked PR                                                                                         | D-P9-6, D-P9-7                    | 0.5      |
| 8    | Docs: PERMISSIONS_MATRIX line, TEST_STRATEGY, HANDOFF, new decision entry                                                                   | steps 1 to 7                      | 0.5      |
| 9    | Full verification: format, lint, typecheck, build, unit, integration, `openapi:check`, `client:check`, Docker build, gitleaks, `pnpm audit` | all                               | 0.5      |
| 10   | Report to you; stop. No merge.                                                                                                              |                                   |          |

Total about 5 to 7 working days. The order of steps 1 to 5 can change; the sweep is the largest and carries the most risk of finding something.

---

## 9. Acceptance criteria for Group 1

Group 1 is acceptable only when **all** of these hold, shown with actual command output:

1. All five new test files pass, and the full existing unit and integration suites pass unchanged (no test deleted, skipped or weakened).
2. `cost-redaction-routes`: Attendant gets no cost key on `cost-history` and on full and delta `sync/pull`; Owner and Manager do get them; the gap detector passes with its allowlist documented.
3. `tenant-sweep`: every discovered route is classified (completeness test passes); no route returns another business's marker or id; no write changes the other business's rows.
4. `security-headers`: the agreed header set is asserted on the four response kinds, and HSTS is checked against the value the app really sends.
5. `log-privacy`: no canary value or credential appears in any captured log line, including the unhandled-error path. If a leak is found, it is reported and not silently fixed.
6. `audit-metadata`: every audit action has an allow-listed key set, and the completeness check passes.
7. `retention-report` (Phase A): counts match the fixture; table counts are identical before and after; no default period exists in the code.
8. `security.yml` runs on the stacked PR; its result (pass, fail or report-only) is reported exactly as GitHub shows it. If CI cannot be read, I say so.
9. Format, lint, typecheck, build, OpenAPI and client checks, Docker build, gitleaks and `pnpm audit` all pass.
10. No change to PR #6's branch, no push to `main`, no deploy, no migration, and D-013 and D-018 text unchanged.
11. The report lists anything still unverified.

---

## 10. Decisions and confirmations I need from you

None of these has been decided on your behalf.

| ID      | Question                                                                                                                                                                                | My recommendation                                                                                                      |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| D-P9-1  | How will PR #6 be merged: merge commit or squash?                                                                                                                                       | Merge commit, so the stacked Group 1 branch needs no rewrite                                                           |
| D-P9-2  | Approve the branch plan in section 1.2: `prompt-9/group-1-security` from `e2259ec`, stacked PR onto `release/main-promotion`?                                                           | Yes                                                                                                                    |
| D-P9-3  | Add `Cache-Control: no-store` to sign-in, refresh, register, invite-accept and reset responses, and possibly to all authenticated JSON (this is a small code change in `bootstrap.ts`)? | Yes for the token-bearing responses; decide separately on all authenticated JSON, which could affect the PWA's caching |
| D-P9-4  | If a Group 1 test finds a real defect, may I propose a fix for approval (as planned), or do you want it reported only?                                                                  | Report first, fix only after your approval                                                                             |
| D-P9-5  | The count-return `reason` free text can hold personal data by accident. Keep as is (documented) or ask the front end to warn users?                                                     | Keep and document for now                                                                                              |
| D-P9-6  | Make `security.yml` a required check? This is a GitHub branch-protection setting that only you can change.                                                                              | Report-only first, decide after one clean week                                                                         |
| D-P9-7  | Add `dependabot.yml`?                                                                                                                                                                   | Optional; I would not add it until the team agrees to receive update PRs                                               |
| D-P9-8  | Is deleting expired credential artifacts (tokens, sessions, reset codes, invitations) outside D-013's "no purge job" instruction, once you set the grace periods?                       | Treat as outside D-013 only with your explicit written approval and your periods                                       |
| D-P9-9  | Build the read-only `retention-report` command (Phase A) now?                                                                                                                           | Yes: it deletes nothing and sets no period                                                                             |
| D-P9-10 | Approve extending log redaction to `email`, `phone`, `displayName`, `endpoint` as defence in depth, **if** the log test shows it is warranted (a change to `logger.ts`)?                | Decide after the test result                                                                                           |
| D-P9-11 | The duplicate **D-067** entries in `DECISION_LOG.md` (count review and reports): approve a new ID for the Prompt 8 reports entry? I will show the proposed ID before any edit.          | Renumber the Prompt 8 entries to the next free numbers after main's, after you approve the exact numbers               |
| D-P9-12 | The three costing observations from PR #6 and the Monday-to-Sunday business week are still open. They are unrelated to Group 1 and I have not changed anything about them.              | Keep tracked separately                                                                                                |

Still open and untouched by Group 1: **D-013** (retention and deletion), **D-018** (hosting, backups, deploy), D-014 Proposed, D-017 Assumed.

---

## 11. Out of scope for Group 1 (waiting on D-013 or D-018)

Personal-data export, erasure or anonymisation, audit-log retention, backup scripts and restore drills, TLS and encryption-at-rest configuration, monitoring and alert routing, secret rotation and a secrets store, operator-specific database roles, a shared rate-limit store, multi-factor authentication, and the privacy notice and breach procedure. These are Groups 2 and 3 in the assessment and are not planned in detail here.

---

## 12. Stop point

This plan has been written and saved. **No implementation has started.** I will wait for your explicit approval, including your answers to section 10, before creating a branch or changing any file.
