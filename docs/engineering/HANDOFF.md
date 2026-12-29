# Handoff

Last updated: 2026-12-10 · Phase: **Prompt 7 implemented (D-065), awaiting review** (Prompt 6 approved) · State: see the sections below

## Prompt 7 status (2026-12-10, corrected): alerts engine, scheduled job, web push (D-065, D-066) — awaiting review

**Delivered.** Persisted low-stock and near-expiry alerts (`GET /alerts` kept, read-only, new `PATCH /alerts/:id`), push subscriptions (`POST /push/subscriptions`, `DELETE /push/subscriptions/:id`), a provider-independent `PushPort`, a PostgreSQL-only scheduled job and worker (`node dist/src/worker.js`), durable one-push-per-product-per-local-day deduplication, retry with backoff, dead-letter and attempt history. Migration `0010_alerts_push`. Full rules, the 3-day boundary and every decision I made are in DECISION_LOG D-065.

**NOT delivered / NOT true (see D-066 for the PWA steps and the device test):** **no real push provider exists.** D-017 is still only Assumed, no VAPID keys or Firebase project exist, so the application runs with `DisabledPush`: alerts are stored and listed, **no push is planned or sent, and no external push has ever been delivered or verified.** To go live: choose the provider (D-017), create and store its keys (D-018 is open), add the adapter, set `PUSH_PROVIDER`, test on a real device, and run the worker as a second process or container (the image CMD still starts only the API). No Redis or queue server was added (a new infrastructure provider).

**Corrections applied (D-066, after your review).** Low stock is now **strictly below** the reorder level; alert read/dismiss is **per user**; push is **one per product per local day** with all reasons in one message; **`GET /alerts` is read-only** (the worker generates alerts, so the list is as fresh as the last pass and is empty if no worker runs; deploy the worker). Real push stays disabled and unverified.

**PWA work outstanding (not done here).** Treat the alert `id` as opaque and show `status`; call `PATCH /alerts/:id`; register the browser with `POST /push/subscriptions` and call `DELETE` on sign-out; the service-worker `push` handler and the notification permission prompt; plus the earlier items (six-decimal quantities, D-064 `clock_suspect` notes, `expired_stock` flag and approve action, variance 403, restricted movements).

**Verification run on the final tree (exact commands):** `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build` clean; `pnpm openapi:check` and `pnpm client:check` up to date; `pnpm test:unit` 27 files, 529 passed, 0 failed; `pnpm test:integration` (PostgreSQL) 20 files, 751 passed, 0 failed (rbac, migrations, schema-drift, isolation and alerts files alone: 297 passed); `docker build` succeeded and `node dist/src/worker.js` loads in the image (it stops on missing configuration as designed); gitleaks on the working tree and on the Git history found no leaks (after replacing literal example push keys in the tests with generated ones). Mutation checks (window 3 to 4 days, strict `<` changed back to `<=`, dedupe removed) each made tests fail, then were restored. CI for commit 1656214 could not be read (GitHub API rate limit, no `gh`); check the Actions tab. Skipped counts are not printed by the runner; none are configured.

**Carried forward, unresolved and not touched:** D-005 (money policy), D-013 (retention and deletion), D-018 (hosting and infrastructure); D-014 Proposed, D-017 Assumed. The `1e-9` six-decimal tolerance; product archiving is not audit-logged; stock projection replay on read is still unmeasured (alerts replay once per business per pass and per `GET /alerts`, so the cost grows with event history); approval of expired stock is sales-only; a genuine offline sale synced after more than 24 h is flagged (D-064); in-memory sign-in throttling is single-instance (D-030).

## Prompt 5 status (2026-12-06): event ingestion, idempotency, projection, pull sync, conflicts

Built on main's sync API (not rewritten): migration `0008_sync_changes`; idempotency conflict with audit; `clock_suspect` and `unit_mismatch` flags; delta pull (`?since=`, `changeCursor`); `GET /stock`, `GET /stock/:productId/batches`, `GET /sync/conflicts`; resolve-twice rule. Tests: `test/integration/sync.test.ts` (42), `src/modules/inventory/domain/projection.test.ts` (10), migration 0008 test, route lists in the rbac and OpenAPI tests. Mutation checks (restored): resolve-twice guard removed (caught); content comparison removed (caught).
**Backdated events (D-064, 2026-12-10):** events more than 24 h before receipt are flagged `clock_suspect`; a backdated sale cannot take an expired batch unapproved. **PWA owner:** a genuine sale synced after more than 24 h of being offline may arrive flagged for manager review. **Prompt 6 corrections (D-063, 2026-12-07):** expired stock needs Owner or Manager approval (`POST /stock/:productId/batches/:batchId/approve-expired`, migration 0009); movements restricted for Attendants; variance Owner and Manager only; D-015 approved; six decimals confirmed. **PWA owner:** the PWA is unchanged and must separately support six decimals, the `expired_stock` flag kind, the approve action, the 403 on variance and the restricted movements shape. **Prompt 6 built (D-061, D-062):** stock-in, adjustment, spoilage, FEFO and count variance through the existing ingestion; two new read endpoints; tightened validation (six decimals, note for adjustment "other", supplier/PO/batch references); no migration. **PWA owner:** see the five behaviour notes in D-062 (rounding, new optional fields, rejections). **D-057 decided (Option A):** stock replays in `(occurred_at, id)` order; `seq` stays the ingestion and cursor authority; D-002 amended. Built under it: a void is replayed after the sale it reverses; `out_of_order` flag for events dated before an already-stored count. **Known limitation (deferred by you):** no past-dated clock check. **PWA owner:** mirror the void-ordering rule; two new `Conflict.kind` values (`clock_suspect`, `unit_mismatch`); optional `since`/`changeCursor`; 409 on used-unit factor edits. D-013 and D-018 remain open and unbuilt; email binding and two-person recovery untouched. Prompt 6 not started.

## D-053 decisions implemented (2026-12-06)

1. **Used units are frozen (D-054):** 409 `unit_in_use` on a changed factor or base flag of a unit that stock events use; a new unit record is required; old units keep their factor. New migration `0007_unit_immutability` (trigger + index). PWA owner: handle that 409 on sync.
2. **Photo storage (D-056):** abstraction kept; no provider, region, bucket or credentials invented; only `local`/`none` accepted; shared adapter contract test added. Production presigned upload stays deferred.
3. **Decimal strings (D-055):** new contracts only; the sync API and PWA product routes keep numbers (pinned by a test).
   OpenAPI and the client were regenerated (the text of the descriptions changed; the new routes document their bodies in prose).

## Prompt 4 status (2026-12-06)

**Delivered** (details and the decisions I assumed are D-047 to D-053 in DECISION_LOG):

- `GET /products` with search (`q`: name, SKU, barcode, any letter case), `categoryId`, `archived=exclude|include|only`, keyset paging; `GET /products/:id` (archived stay readable); `POST /products/:id/restore`; optional `barcode` on the existing product create/edit routes.
- Categories: `GET/POST /categories`, `PATCH/DELETE /categories/:id` (delete refused while any product, archived or not, uses it).
- Seeded catalogue: `GET /catalogue` (search, category, `alreadyAdded`), `POST /products/from-catalogue` (up to 100, all or nothing, safe to repeat).
- Units: `GET /products/:id/units`, `GET /products/:id/convert` (exact decimal arithmetic; 50 kg bag to cups and back tested).
- Photos: storage port with local-disk and memory adapters, `PUT/GET/DELETE /products/:id/photo`, content checked by its bytes, size limit, tenant-scoped keys. **No S3 adapter** (no provider chosen, D-016/D-018).
- OpenAPI and the TypeScript client regenerated. **No new migration** (`barcode` and `photo_key` already existed), no new dependency. New settings: `MEDIA_STORAGE`, `MEDIA_LOCAL_DIR`, `MEDIA_MAX_BYTES` (`.env.example`, env tests).
- Unchanged: Prompt 3 (auth, roles, two-person recovery, mandatory email binding), the sync/event code from `main`, D-013 and D-018 (open, unbuilt).

**Needs your decision** (D-053): unit edits in place on units that events reference; where photos live in staging (provider); whether the PWA should read quantities as strings. **Notes to the frontend owner:** new read routes mirror the existing contract; photos are fetched from `GET /products/:id/photo` with the bearer token (sync pull does not carry them).

### Verification (this machine, 2026-12-06, Git Bash, pnpm 9.15.9, PostgreSQL 17 in Docker)

| Command                                                              | Result                                                                       |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`     | all exit 0                                                                   |
| `node dist/scripts/generate-openapi.js --check`, `pnpm client:check` | both up to date (after regeneration)                                         |
| `pnpm test:unit`                                                     | **22 files, 414 tests passed** (was 400)                                     |
| `pnpm test:integration`                                              | **15 files, 564 tests passed** (was 485); 0 leftover `afro_test_*` databases |
| `migrate up / down 6 / up / status` on an empty database             | six applied, six reverted, six re-applied; no new migration in this phase    |
| `docker build -t afro-inventory-backend:local .`                     | exit 0                                                                       |
| `gitleaks dir` (Docker image)                                        | no leaks found                                                               |

Tests added: `test/integration/catalogue.test.ts` (23: search and ranking, wildcards, paging, 1,500-product timing, archive and restore, barcode, categories, catalogue and bulk add including atomic rollback, conversion both ways, photo upload/replace/remove/refusals/limits/legacy/503, role matrix, tenant isolation with two businesses), `src/modules/catalogue/catalogue.test.ts` (11: decimal maths, photo signatures, cursor, LIKE escaping, storage adapters and path-traversal keys), 2 config tests, 1 redaction test, 15 route rows in `rbac.test.ts` (every new route x every role), OpenAPI route lists. Mutation checks by hand (broken, confirmed to fail, restored): photo type not matched to its bytes (caught by 1 integration test); LIKE escaping removed (caught by 1 integration and 1 unit test). The 1,500-product timing test measures wall-clock and could fail on a very busy machine.

**Machine note:** this computer's C: drive is nearly full (about 1 GB free); a full disk was the cause of one earlier unit failure. Free space for reliable local runs.

## Earlier phases (Prompt 3 and its close-out, kept for reference)

## Prompt 3 close-out record (2026-12-06)

- **Merge commit:** `4c7a85044b4867a8aadc42b9694cd8d0bd98c44f` (parents c397e4d and a388ba4), pushed to `origin/staging` only.
- **GitHub Actions run 47661084716** for that commit: `completed` / `success`; every step succeeded (install, format, lint, type-check, unit, integration against PostgreSQL, build, OpenAPI, client, Docker image). Test totals were not read from the CI logs.
- **Local verification of the merge:** 400 unit tests and 485 integration tests passed; format, lint, typecheck and build clean; OpenAPI and client up to date.
- **Migrations 0001 to 0006:** `migrate status / up / status / down 6 / status / up` on an empty database: six applied, six reverted, six re-applied; 20 forced-RLS tables; scratch database dropped, no `afro_test_*` leftovers.
- **Docker build** `docker build -t afro-inventory-backend:local .`: exit 0. **Gitleaks** (Docker image, `dir`): no leaks found.
- **Git:** after the push `staging` was clean and level with `origin/staging`; `main` stayed at a388ba4 (nothing pushed, merged into or deployed).
- **Follow-up commits after the merge** (test change, then this note) are checked on GitHub separately; see the final report.

### The first unit-test failure after the merge

The output of that run was piped through `tail` and not saved, so **the original failure cannot be identified**. Reproduction attempts: 6 runs on an idle machine passed; under load (integration suite running at the same time) two different failures appeared:

1. `test/unit/openapi.test.ts` "keeps clients/typescript/schema.d.ts in sync with the spec": `TestTimeoutError: Test timed out in 5000ms`. The test starts a second Node process and the unit config uses the 5 s default. The client itself is fine (the same check passes alone). The test now has a 30 s limit (same as the integration config). The earlier one-off client-generation timeout noted above was very likely this test.
2. `src/platform/database/migrator.test.ts` "rejects gaps in the version sequence": `ENOSPC: no space left on device` writing a temp file. **The C: drive of this machine is about full** (about 1 GB free of 238 GB at the last check; 0 bytes at one moment while the integration suite was running, because its databases live in Docker's disk file on C:). This is an environment fault, not a code defect.

Which of the two the original failure was is **not established**. Both are resource problems on this machine; neither reproduces on an idle machine with free disk. Free disk space on the development machine is needed for reliable local runs; nothing was deleted from it.

### Upgrade coverage 0005_sync_api to 0006_operator_identity

Migration 0006 does not reference `stock_event`, `device`, `sync_state` or any other sync table (it changes `operator_*`, `operator_audit`, `password_reset` and `registration_invite`), so interference is not expected. As a regression guard the upgrade test now seeds a device, a `sale`, the `sale_void` reversing it, and a `count` event (payloads as in `src/modules/inventory/schemas.ts`), and asserts after the upgrade: same rows in the same `seq` order, `sale_void` payload and `reverses_event_id` link intact, `count` payload intact, `sync_state.last_seq` unchanged, the log still append-only (UPDATE refused with AF001), a further `count` event still accepted, and after reverting 0006 all four events and the purchase order remain. `stock_in` (batch) fixtures were not added because 0006 has no relation to batches.

## Merge of `origin/main` into `staging` (2026-12-06)

- `main` (a388ba4, "feat(inventory): sync API for the PWA") had its own `0005_sync_api`. It is **preserved unchanged**. Prompt 3's operator-identity migration is now **`0006_operator_identity`** (file rename only; content unchanged apart from its header comment). History: 0001_tenancy_identity, 0002_catalogue_inventory, 0003_identity_access, 0004_operator_access, 0005_sync_api, 0006_operator_identity.
- **Applied-anywhere check (safeguard 1):** the only persistent database visible from this machine (local Docker `afro_dev`) holds only 0001 and 0002; neither 0005 was ever applied there. CI databases are throwaway. No staging or production database exists (D-018 open). I cannot see developers' private databases: anyone who ran either 0005 against a private database must recreate it or tell us before upgrading.
- **`AUTH_DEMO_REGISTRATION_CODE` removed** from the merged backend (config, `.env.example`, service). Registration codes stay email-bound in application, CLI, service and database; the setting is now ignored and a test proves `123456` is refused even if the variable is set. **Action for the PWA owner (not done here, frontend untouched):** check whether the demo frontend relies on registration code `123456` and coordinate any frontend change separately.
- All other changes from `main` are kept (sync API, inventory module, OpenAPI and client artifacts, tests).
- Upgrade tests: a database at 0005_sync_api seeded with main's data (supplier fields, favourite product, default unit, purchase order, sync conflict, mutation receipt, plus a legacy unbound code) upgrades with only 0006, keeps every row, enforces the new rules and reverts cleanly; the 0004-data upgrade now applies 0005 and 0006. Stock events of type sale_void/count are not seeded in that test.

## Where Prompt 3 stands

BE-04, BE-05, BE-06 (authentication, RBAC, staff invites) are delivered. Nothing about Prompt 4 has been started. No frontend change, no P1 feature, nothing on `main`, nothing deployed. **D-013 and D-018 remain open and unimplemented.**

## What changed in this round (your requirements of 2026-12-06)

1. **Operators are individually authenticated (D-045).** Each operator has an Ed25519 key pair made on their own machine (`operator keygen`); the database stores public keys only; the private key is a passphrase-encrypted file; the passphrase is typed on a terminal and never accepted from arguments, environment, files or pipes. A command counts as that person's only if the key proves possession (signs a fresh challenge that verifies against the registered key). The shared database credential gives a connection, not an identity. Every operator command is authenticated and signed.
2. **Two-person Owner recovery, enforced (D-043).** `owner-reset request` (operator A, records the Owner, the verification channel and the reason, issues nothing) then `owner-reset approve` (a different operator B). The command refuses a co-approver who is the requester; the database also refuses it (CHECK and trigger), refuses a decision unless both people are active operators, refuses edits to a signed request, and refuses any operator-issued reset code that does not belong to an approved two-person request. With only one operator the request waits and expires; there is no override.
3. **Email binding is mandatory everywhere (D-042).** `--email` required in the CLI and service; sign-up refuses a code with no bound address; migration 0006 adds database CHECKs (`registration_invite_email_required`, `registration_invite_operator_required`, `NOT VALID` so legacy history is kept). Open unbound legacy codes are revoked by the migration.
4. **Audit.** `operator_audit` now records both authenticated operator ids, the verification channel, the affected business and Owner, the request id, the outcome and a signed copy of each action. `operator audit-verify` re-checks every signature and that the columns still match what was signed. No row holds a code, password or hash.
5. **Everything else pending in Prompt 3 is approved** (D-044 values, numeric defaults, D-031, D-033 to D-038, code lives 14 days and 24 h), recorded in DECISION_LOG.

Single-operator `owner-reset --verified-by` (2026-12-03) no longer exists; codes issued with it are spent by migration 0006.

## Approved decisions

D-011, D-012 (note 1 retained), D-041, D-039, D-035 (mechanism superseded by D-043/D-045), D-030, D-032, D-044, D-042, D-043, D-045, the numeric defaults, D-031, D-033 to D-038, D-010 and the earlier approved set. Details in DECISION_LOG.

## Open (not approved, not built)

1. **D-013** data erasure and retention.
2. **D-018** hosting, secrets store, backups, deploy.
3. Smaller points I did not decide: `Retry-After` on 429; ownership transfer; email provider; notifying an Owner when a recovery code is issued; where operator key backups and the operator list live once hosting is chosen.

## Verification (this machine, 2026-12-06, Git Bash, pnpm 9.15.9, PostgreSQL 17 in Docker on 127.0.0.1:54329)

| Command                                                                                                                | Result                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`                                                       | all exit 0                                                                                                                                     |
| `pnpm test:unit` (= `vitest run --config vitest.unit.config.ts`)                                                       | **21 files, 399 tests passed**                                                                                                                 |
| `pnpm test:integration` (= `vitest run --config vitest.integration.config.ts`; real PostgreSQL, one database per file) | **14 files, 427 tests passed**; 0 leftover `afro_test_*` databases                                                                             |
| `node dist/scripts/generate-openapi.js --check`, `pnpm client:check`                                                   | both up to date                                                                                                                                |
| `migrate.js status / up / status / down 5 / status / up` on an empty database                                          | 5 applied, all 5 reverted, all 5 re-applied; 17 forced-RLS tables (unchanged); database dropped                                                |
| Migration 0006 over a database holding 0004 data (`migrations.test.ts`)                                                | open unbound codes and single-operator reset codes withdrawn, history kept, new constraints enforced                                           |
| Operator CLI against an empty migrated database, run by hand                                                           | bootstrap of two operators; third refused; list; commands that need a key refuse without a terminal; `audit-verify` passes; audit rows written |
| `docker build -t afro-inventory-backend:local .`                                                                       | exit 0; image contains `dist/scripts/operator.js` and `dist/src/operator/{commands,keys}.js`                                                   |
| `gitleaks dir` (Docker image)                                                                                          | no leaks found                                                                                                                                 |

Before this round: 390 unit and 406 integration tests. A first full run during the work showed one failure each from my own changes (migration file list, Kysely schema drift types) and one 5-second timeout of the client-generation test while the machine was busy; all fixed or passing on the final run above.

**Mutation checks** (broken by hand, confirmed to fail, restored; file contents re-checked): requester allowed to approve their own request, caught by 3 tests; requester signature not verified at approval, caught by 3; authentication without proof of key possession, caught by 3; database trigger requiring an approved request for operator-issued codes removed, caught by 1; database email-binding CHECK removed, caught by 3; sign-up accepting an unbound code, caught by 1. Removing only the database CHECK against self-approval stayed green because the trigger and the audit CHECK also stop it (layering, not a gap).

Tests added or changed: `test/unit/operator-keys.test.ts` (9), `test/integration/operator.test.ts` (rewritten, 30), `registration.test.ts` (3 new, others adapted), `migrations.test.ts` (0006 upgrade tests, counts), `schema-drift` types, harness `test/support/operators.ts` and `api.registrationCode({ email })`.

## Git and CI

- Committed and pushed to `origin/staging` only (author Agholor David, no attribution lines): **`507e3d5ee1286ac97355f954e05c078ee11d0830`**, on top of `8b96fba`. Nothing on `main`, no force-push, no merge, nothing deployed.
- **GitHub Actions for `507e3d5`**: run 47658142619, `completed` / `success` (confirmed from the API). Steps all `success`: install, format, lint, type-check, unit tests, integration tests against the PostgreSQL service container, build, OpenAPI up to date, client up to date, Docker image builds. CI test totals were not read from the logs.
- The docs-only commit that records this section has not itself been checked on GitHub.

## Known limits (stated plainly)

- **The database credential is still powerful.** Someone holding it can write SQL: disable a trigger, register a key of their own, insert rows. Edited or unsigned-where-signed rows are detected by `audit-verify`; the act is not prevented, and a fake operator account inserted directly is detectable only by people comparing fingerprints. Keep that credential with few people, in a secrets manager (D-018, open).
- **Two colluding operators, or one person holding two keys, defeat the two-person rule.** The first two keys are trusted when registered at install.
- **Owner identity verification is human.** The software records the channel; it cannot check it. No notification reaches the Owner.
- **Not covered by automated tests:** the interactive passphrase prompt and key-file handling in `scripts/operator.ts` need a real terminal; I checked only the parts that do not (above). The key, signing, verification and command logic are tested.
- In-memory rate limiting is single-instance (D-030); scaling out needs Redis or PostgreSQL first.
- CI totals are not read from logs; the counts above are local.

## Exact next step

Stop. Wait for your review. **Prompt 4 has not been started.**

## Prompt 8 status (2026-12-12): reports, CSV and exact costing (D-067, D-068) — implemented in the working tree, NOT committed, awaiting review

**Delivered.** `GET /reports/sales|movers|waste|weekly`, the kept `GET /reports/summary`, and `GET /reports/export.csv?kind=summary|stock|sales|movers|waste|weekly` (Owner and Manager only), migration `0012_report_indexes` (was 0011 before the 2026-12-12 renumbering), the `report.exported` audit action, the new `modules/reports`. The old floating-point report code in the inventory module was removed.

**D-005 approved and built (D-068).** `GET /reports/stock-value`, `GET /reports/margin`, values in waste, weekly, summary, the count-variance read (losses only) and the CSV kinds `stock-value` and `margin`. Costing is exact (bigint minor units, cumulative half-up rounding per delivery batch); unknown cost is never valued or shown as 0; margin always carries its coverage; a sale recorded before its delivery is costed from it and flagged. The Prompt 6 projection was changed for this (authorised) and its tests pass identically before and after.

**PWA owner.** `GET /reports/summary` has no `costOfSalesMinor`, `grossProfitMinor`, `marginPct`, `wasteValueMinor`, `stockValueMinor`: use `margin` (always show `coverageBps` and say "on costed sales" when `complete` is false), `stockValue` (`complete` false means some stock has no cost) and `wasteByReason[].valueMinor`. `valueMinor` in `GET /stock` is now exact and covers known-cost batches only. `costPerBaseMinor` is informational: never multiply it. Movement allocations have `costMinor` and `costedFromLaterDelivery` for Owner and Manager. Quantities in the new reports are decimal strings. Week is Monday-Sunday in the business time zone (assumption). `reorder` now uses "strictly below" like the alerts.

**Known limits.** Reports that need stock on hand or cost (movers slow list, weekly, summary, margin, stock value, waste, stock CSV) replay the whole history: 8.4 s at 300 000 events in an extreme test shop (6.3 s before exact costing). See D-068 item 9 for the costing limits. Sales dates use the device `occurred_at`. Carried forward unchanged: D-013, D-018 open; D-014 Proposed; D-017 Assumed; Prompt 7 push provider unconfigured and the worker not deployed; Prompt 6 and 7 limitations.

**Git.** Work is on `staging`, uncommitted. You said the workflow now pushes approved work directly to `origin/main`; **nothing was pushed or changed**, and the pre-push inspection (divergence, CI triggers, required checks, branch protection, deploy workflows) is still to do.

## Prompt 9 Group 1 status (2026-12-12): security tests and CI security workflow — on branch `prompt-9/group-1-security`, NOT committed, awaiting review

Scope is the approved plan `PROMPT_9_IMPLEMENTATION_PLAN.md`. Test-only plus one new workflow file and documentation; no production code, migration or existing test was changed. Results and every verification command are in `PROMPT_9_GROUP_1_COMPLETION_REPORT.md`.

- **Defect found (F-1), not fixed, awaiting approval:** `PUT /suppliers/:id` and `PUT /purchase-orders/:id` with an id that belongs to another business return 500 `internal_error` instead of a 4xx. Row-level security stops the write, so isolation holds; only the status code and an error log line are wrong. The sweep pins today's behaviour and fails when it is fixed.
- **Still open (need your decision):** D-P9-3 (Cache-Control no-store; **closed by D-076**), D-P9-6 (make the security workflow a required check), D-P9-7 (Dependabot, not added), D-P9-9 (read-only `operator retention-report`, blocked), D-P9-10 (extend log redaction), D-P9-11 (decision IDs; the duplicate D-067 is not renumbered). D-013 and D-018 stay open: no retention deletion, erasure, backup or hosting work was done.

## Platform Operator dashboard sign-in and credential reset (D-071, D-072, 2026-12-16): merged to `main` (PR #9, `dcfbecd`), not deployed

Merged through PR #9 (branch `feature/operator-session-auth`, merge commit `dcfbecd`); also adds migrations `0013_operator_api` and `0015_operator_credential_reset` and D-072. Routine operator work (registration invitations) now uses password + TOTP sessions; the signed command line remains for provisioning and Owner recovery. New migration `0014_operator_web_auth`; new env `OPERATOR_MFA_KEY` (required for operator sign-in; 503 without it). New commands: `operator account set-credentials` (your own first time only) and the two-person reset `request-credential-reset`, `approve-credential-reset`, `claim-credentials` (D-072). Frontend contract: `PLATFORM_OPERATOR_FRONTEND_API_HANDOVER.md`; backend contract: `OPERATOR_API.md`; procedures: `OPERATOR_RUNBOOK.md` section 8. The signed-HTTP scheme of D-070 was removed before release. **Before production:** set `OPERATOR_MFA_KEY` on Render, apply migrations 0013 to 0015, provision at least two operators, set `TRUST_PROXY=true`, single API instance only (in-memory rate limits), backups and monitoring unchanged and still to be done, decide email delivery.

## Production-readiness hardening (D-075, 2026-12-17): on branch `feature/production-readiness-hardening`, awaiting review

Documentation corrections (stale statuses, D-018 Render proposal, `DEPLOYMENT_AND_RECOVERY_RUNBOOK.md` draft); new signed command `operator sessions prune` (dry run by default, required `--older-than-days`, 90-day policy, counts only, signed audit, application still cannot delete sessions; no migration); start-up warnings for `OPERATOR_MFA_KEY` and `TRUST_PROXY` in staging and production. Still open: D-018 and D-013, email delivery, backups, monitoring, export and erasure, provisioning of the production operators.

## Production security hardening (D-076, 2026-12-21): on branch `feature/production-security-hardening`, awaiting review

Not pushed, merged or deployed. In staging and production the API now refuses to start without `OPERATOR_MFA_KEY`, an explicit `TRUST_PROXY` (`false` or a number of proxy hops; `true` is refused) and `API_INSTANCE_COUNT=1` (a declaration, not a check). Every response is `Cache-Control: no-store` unless the route sets its own (health, readiness and the API documentation are left alone). The costing-report field names are on the cost-redaction list, with a drift guard test; role, audit-isolation and forced-password-change tests were added. Details and the open points (proxy hop count on the real host, shared rate limiter, D-018): `DECISION_LOG.md` D-076.
