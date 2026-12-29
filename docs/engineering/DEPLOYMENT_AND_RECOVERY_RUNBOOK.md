# Deployment and recovery runbook (DRAFT / PROPOSAL)

Status: **draft prepared 2026-12-17. Nothing in this document has been executed.** No production system, Render account, secret or database was accessed to write it. Render is the host the owner has named; the hosting decision D-018 is still **open** (see D-018 in `DECISION_LOG.md`).
Anything that depends on how Render behaves is marked **VERIFY**: it must be confirmed in Render's current documentation or dashboard by someone with access before it is relied on. Placeholders look like `<this>`. No secret value belongs in this file.

## 1. What runs

| Part                  | How it starts                                                         | Notes                                                                                                                                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API                   | `node dist/src/main.js` (the Docker image's `CMD`)                    | Fastify/NestJS. Health: `GET /health` (process alive), `GET /ready` (database reachable and migrations current). **Exactly one instance** (in-memory rate limits, D-030/D-044).                                                                          |
| Alerts worker         | `node dist/src/worker.js` (same image, a separate background service) | Scheduled alerts job; any number may run, database locks keep them safe. **Without it no low-stock or near-expiry alert is ever created**: `GET /alerts` only reads what the worker stored. Environment and health check: section 1a.                    |
| Migrations            | `node dist/scripts/migrate.js <up\|down\|status>`                     | An **explicit deploy step, never run at boot**. Uses `MIGRATION_DATABASE_URL` (the schema-owner role), else `DATABASE_URL`. After `up` it grants the runtime role its privileges when `APP_DB_ROLE` is set. `down` is refused in staging and production. |
| Operator command line | `node dist/scripts/operator.js ...` (`pnpm operator` locally)         | Run from a trusted place by a named operator with their own key file; uses `MIGRATION_DATABASE_URL`. **Never** run it inside, or give its credential to, the internet-facing API.                                                                        |

## 1a. Running the alerts worker

Run it as a **background worker** (no public port), from the same image and commit as the API, with the command `node dist/src/worker.js`. Deploy it after the migrations, like the API.

It reads the same configuration loader as the API, so it **refuses to start** (exit code 1) without all of:

| Variable                          | Value                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `APP_ENV`                         | the API's value                                                                                                                |
| `DATABASE_URL`                    | the runtime role, as the API                                                                                                   |
| `DATABASE_SSL`, `DATABASE_SSL_CA` | as the API                                                                                                                     |
| `AUTH_JWT_SECRET`                 | at least 32 characters. The worker signs no tokens, but the loader requires it in staging and production. Use the API's value. |

The worker also deletes discard details older than 90 days, hourly (`DEVICE_DISCARD_RETENTION.md`); the API does the same, so this does not depend on the worker running.

Optional: `ALERTS_INTERVAL_SECONDS`, `DATABASE_POOL_MAX`, `LOG_LEVEL`. It does not need `OPERATOR_MFA_KEY`, `TRUST_PROXY`, `API_INSTANCE_COUNT` or `CORS_ORIGINS`, and must never be given `MIGRATION_DATABASE_URL`.

**Health check: do not use the API's.** The worker serves no HTTP, so `/health` and `/ready` cannot answer. The image's Docker `HEALTHCHECK` calls `/health`, so a worker container run with plain Docker is reported unhealthy although it works: start it with `--no-healthcheck` (Compose: `healthcheck: { disable: true }`). On a host, create a service type with no HTTP health check (**VERIFY** how Render treats the image's `HEALTHCHECK` for background workers). Judge it by: the process is running (restart on exit), its log shows `alerts worker started`, and no repeated job errors follow. Nothing else reports that it has stopped; monitoring for that is not built.

## 2. Environment variables

Set these in the host's secret store or environment settings (**VERIFY** how Render stores secrets and who can read them). Values are never committed and never pasted into chat, tickets or logs.

### API service (the worker's list is in section 1a)

| Variable                                                           | Production / staging value                                                                                                                                                                                                                            | Why                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                                                          | `production` or `staging`                                                                                                                                                                                                                             | Switches on the stricter checks below (the process refuses to start if they fail).                                                                                                                                                                                                                                                                        |
| `DATABASE_URL`                                                     | the **runtime** role (not the owner), database name not containing `test`                                                                                                                                                                             | Row-level security only protects tenants when the application is not the table owner.                                                                                                                                                                                                                                                                     |
| `DATABASE_SSL`                                                     | `verify-full` (anything else is refused)                                                                                                                                                                                                              | The server certificate and host name are checked (D-083). `DATABASE_URL` must not carry `sslmode` or other `ssl` parameters.                                                                                                                                                                                                                              |
| `DATABASE_SSL_CA`                                                  | unset for a public certificate authority; otherwise the authority's PEM text                                                                                                                                                                          | Needed when the database certificate is signed privately. **VERIFY** which applies before deploying. A wrong value does not stop the API from starting; see "Start-up is not readiness" below.                                                                                                                                                            |
| `AUTH_JWT_SECRET`                                                  | at least 32 random characters, unique per environment                                                                                                                                                                                                 | Signs business access tokens. Enforced.                                                                                                                                                                                                                                                                                                                   |
| `CORS_ORIGINS`                                                     | the frontend origin(s), `https://host` with no path, never `*`                                                                                                                                                                                        | Enforced.                                                                                                                                                                                                                                                                                                                                                 |
| `TRUST_PROXY`                                                      | **required, explicit.** The number of reverse proxies in front of the API (`1` behind Render alone; **VERIFY** what Render and anything in front of it append to `X-Forwarded-For`), or `false` if clients reach the API directly. `true` is refused. | The API refuses to start without it (D-076). A number makes the API read the client address that many hops from the right, so a client cannot forge its own address; `true` would trust a forgeable first entry. Wrong values either let everyone share one address (a few failed logins lock everyone out) or let a client dodge the per-address limits. |
| `OPERATOR_MFA_KEY`                                                 | base64 of 32 random bytes (see below)                                                                                                                                                                                                                 | Encrypts operators' authenticator secrets. **Required in staging and production: the API refuses to start without it, or with an invalid one (D-076).** Development and test are unaffected.                                                                                                                                                              |
| `API_INSTANCE_COUNT`                                               | **`1`**                                                                                                                                                                                                                                               | A declaration, not a check: rate-limit counters live in memory, so more than one API instance would multiply every limit (D-030, D-044). The API refuses to start unless it is `1`. Setting it does not make a second instance safe; do not run one.                                                                                                      |
| `STOCK_CACHE_MAX_EVENTS`                                           | unset (100000)                                                                                                                                                                                                                                        | Stock events kept in memory (D-081). Lower it on a very small instance; `0` turns it off.                                                                                                                                                                                                                                                                 |
| `DEVICE_RECORDS_PER_USER_DAILY`, `DEVICE_RECORDS_PER_DEVICE_DAILY` | unset (40, 20)                                                                                                                                                                                                                                        | Daily limits on discard records (D-079).                                                                                                                                                                                                                                                                                                                  |
| `LOG_LEVEL`                                                        | `info` (debug and trace are refused)                                                                                                                                                                                                                  |                                                                                                                                                                                                                                                                                                                                                           |
| `PORT`, `HOST`                                                     | as the host requires (`HOST` defaults to `0.0.0.0`)                                                                                                                                                                                                   |                                                                                                                                                                                                                                                                                                                                                           |
| `ENABLE_API_DOCS`                                                  | unset or `false`                                                                                                                                                                                                                                      | Docs are off by default in production.                                                                                                                                                                                                                                                                                                                    |
| `MEDIA_STORAGE`                                                    | `none` until photo storage is decided (D-016)                                                                                                                                                                                                         | `local` in production needs `MEDIA_LOCAL_DIR` on a persistent disk.                                                                                                                                                                                                                                                                                       |
| Optional tuning                                                    | `OPERATOR_SESSION_IDLE_MINUTES` (15), `OPERATOR_SESSION_MAX_HOURS` (8), `OPERATOR_CHALLENGE_MINUTES` (5), the `AUTH_*` limits                                                                                                                         | Defaults are the approved values.                                                                                                                                                                                                                                                                                                                         |

**Start-up is not readiness.** Two different things can be wrong, and they show differently:

- **The configuration is invalid** (for example `DATABASE_SSL` other than `verify-full`, or an `ssl*` parameter in the URL, however it is encoded): the process exits with code 1 and names the variable.
- **The configuration is valid but the database cannot be reached or its certificate cannot be verified** (untrusted authority, wrong host name, wrong CA, database down): the API and the worker **still start and keep running**, because connections are opened when first needed. `GET /ready` returns 503 and requests that need the database fail. `GET /health` still returns 200, so **the image's Docker health check reports the container healthy**. Judge a deployment by `/ready`, never by `/health` or by the process running; point the host's deploy check at `/ready` if it allows one (**VERIFY**). The logs show `device_retention_job_failed` (API and worker) and `alerts_job_failed` (worker); these name the error type, not the certificate problem. `node dist/scripts/migrate.js status` connects at once and prints the reason.

Generating secrets (run on a trusted machine, paste straight into the secret store, do not save to a file):

- `AUTH_JWT_SECRET`: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
- `OPERATOR_MFA_KEY`: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`

### Migration step only (a separate job or a trusted shell, not the API)

`MIGRATION_DATABASE_URL` (schema-owner role) and `APP_DB_ROLE` (the runtime role's name). The owner credential must not be an environment variable of the API or the worker.

## 3. Before every deploy

1. CI is green on the commit to deploy (format, lint, typecheck, unit, integration against PostgreSQL, build, OpenAPI and client checks, Docker build); the Security workflow's Secret scan reports no leak.
2. `node dist/scripts/migrate.js status` against the target shows which migrations are pending.
3. For a database that has pending migrations: a **verified backup exists** (section 5) and the order below is followed (staging first).
4. The API stays at one instance; the previous image tag is noted so the application (not the database) can be rolled back.
5. After the new instance starts, read its first log lines: in staging and production the API **refuses to start** (exit code 1, message on stderr naming the variable and the rule, never a value) if `OPERATOR_MFA_KEY` is missing or invalid, `TRUST_PROXY` is not set explicitly (or is `true`), or `API_INSTANCE_COUNT` is not `1` (D-076). If `TRUST_PROXY=false` is set on purpose, the API starts and logs one WARN (`event: config_warning`, code `TRUST_PROXY_DISABLED`).

## 4. Applying migrations 0001 to 0020 (and any later one)

Staging first, then production, each preceded by a verified backup (an empty new database needs none). `migrate.js up` applies every pending file in order, so the same steps serve a new database (all of 0001 to 0020 pending) and an existing one.

1. Take and verify a backup (section 5). Record its identifier.
2. `migrate.js status`: note what is pending and check it against the table below. Stop if it lists a migration this table does not, or names that differ: the database may come from another branch.
3. `migrate.js up` with `MIGRATION_DATABASE_URL` and `APP_DB_ROLE` set (each file in its own transaction, then the runtime role's grants are re-applied). The runtime role must already exist.
4. `migrate.js status`: expect no pending; `GET /ready` on the API returns ready.
5. Read-only checks (as the owner): the tables `operator_credential`, `operator_session`, `operator_credential_reset` exist and `app_user` has `must_change_password`; the application role cannot read `operator_audit` and cannot `DELETE` from `operator_session` (the automated suite proves this on a disposable database; repeat one query by hand).
6. Deploy the application image that matches the migrations.

| Migration                        | What it adds                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `0001_tenancy_identity`          | currencies, businesses, users, devices, row-level security conventions                      |
| `0002_catalogue_inventory`       | categories, products, units, suppliers, stock events, batches, counts                       |
| `0003_identity_access`           | sessions, refresh tokens, staff invites, password resets, business audit log                |
| `0004_operator_access`           | registration invitations and operator-run Owner recovery                                    |
| `0005_sync_api`                  | what the offline phone app needs: void and count events, sync tables, idempotency receipts  |
| `0006_operator_identity`         | individual operator keys, two-person recovery, signed operator audit                        |
| `0007_unit_immutability`         | a used unit's conversion factor can no longer change                                        |
| `0008_sync_changes`              | extra conflict flag kinds                                                                   |
| `0009_count_review`              | counts sent for review                                                                      |
| `0010_expired_stock_approval`    | approval needed to sell from an expired batch                                               |
| `0011_alerts_push`               | alerts and push subscriptions                                                               |
| `0012_report_indexes`            | one report index (no data change)                                                           |
| `0013_operator_api`              | narrow application-role access for operator invitations; a revoked invitation stays revoked |
| `0014_operator_web_auth`         | operator dashboard credentials and sessions                                                 |
| `0015_operator_credential_reset` | two-person operator credential reset                                                        |
| `0016_staff_direct_accounts`     | `app_user.must_change_password` for accounts created by an Owner or Admin                   |
| `0017_device_discard_records`    | 90-day table for the items of changes thrown away on a phone                                |
| `0018_business_directory`        | ids-only list so the alerts and cleanup jobs work under an ordinary database owner          |
| `0019_temporary_password`        | `app_user.temporary_password_hash`, so a temporary password stays refused                   |
| `0020_discard_items`             | a discarded-changes record may hold 500 items; reverting keeps larger rows                  |

**Rollback consequences (read before applying).**

- **An older image does not become ready on a newer database.** `GET /ready` requires the applied migrations to be exactly the ones the image ships, so after a migration, rolling the application back alone leaves it failing its readiness check. A rollback across a migration means restoring the backup, or rolling forward with a fix. Rolling back between images with the same migrations is safe.
- `migrate.js down` is **refused in staging and production**, by design. Reverting a migration there means restoring the verified backup.
- 0015's own down step refuses once any credential-reset request exists (signed history must not be deleted), and 0014's down step deletes operator credentials and sessions. So after the first operator credential or reset exists, "roll back the schema" means **restore from backup**, and everything written since the backup (including business data) is lost. That is why the backup is verified first and why migrations go to staging first.

## 5. Backup and restore drill checklist (D-018 and D-013 are open: retention window and tooling are decisions)

Proposal on record: provider-managed daily snapshot plus point-in-time recovery where the plan offers it, 30-day retention, a documented restore drill each quarter. **VERIFY** what the chosen Render database plan actually provides.

Before a production migration, and at least quarterly:

1. Take a backup (provider snapshot, or `pg_dump` with the owner role from a trusted machine). Note time, size and identifier.
2. Restore it into a **scratch** database (never over the live one).
3. Against the scratch database run `migrate.js status` (applied list equals production), a row count of `business`, `app_user`, `stock_event`, and `operator audit-verify` (must report all signatures verify).
4. Start the API against the scratch database with a throw-away configuration (not production secrets) and call `/ready`.
5. Record: backup age, restore duration, checks passed, who did it. Delete the scratch database.
6. A backup that has not been restored and checked is not counted as a backup.

## 6. Operator provisioning order (needs two people with two separate machines)

1. Each person generates their own key on their own machine: `operator keygen --out <file>` (passphrase typed at the prompt, never in an argument). They keep the key file private; only the public key and its fingerprint are shared.
2. The first two operators are registered with `operator account bootstrap` (the only moment the shared database credential is enough; each person confirms their own fingerprint aloud, see `OPERATOR_RUNBOOK.md` section 6). Further operators need the two-person add procedure.
3. Each operator then sets their own first dashboard sign-in: `operator account set-credentials --key <file> --handle <own handle> --email <email> --reason <text>`, signs in, changes the temporary password and enrols an authenticator, and stores the 10 recovery codes.
4. On **staging**, rehearse the two-person credential reset once (`request-credential-reset`, `approve-credential-reset` by the other operator, `claim-credentials` by the target) and Owner recovery's two-person rule, before relying on them in production.

## 7. Go-live smoke test (run on staging, then once on production after deploy)

1. `/health` and `/ready` are OK; `/docs` is not served in production.
2. Operator signs in (password, authenticator), creates an invitation for a test address, copies the code, and the list shows it as `UNUSED`.
3. A new business registers with that code and email; one Owner exists; the Owner signs in; the invitation shows `USED`; reusing the code and using another email are refused. (Sign-up is open, D-073: registering **without** a code also works, so codes do not control who can sign up.)
4. Revoke a second invitation; it can no longer be redeemed.
   5a. The worker is running and, after one interval, a product below its reorder level appears in `GET /alerts`.
5. Attendant check: an Attendant account sees no cost or margin fields.
6. Rate-limit check for `TRUST_PROXY`: failed operator logins from two different networks must not slow each other down. If they do, the proxy setting is wrong.
7. Logs contain no passwords, codes, tokens or emails (spot check a few request lines).
8. Remove the test business and test operator invitation records only through approved procedures (nothing is hard-deleted by the application; coordinate with the data-retention decision D-013).

## 8. Recovery scenarios

| Situation                                                                       | What to do                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An operator lost their authenticator but has a recovery code                    | Sign in with the recovery code; it forces enrolment of a new authenticator and issues new codes.                                                                                                                                                    |
| An operator lost authenticator and recovery codes (still has their signing key) | Two-person credential reset (section 6, step 4).                                                                                                                                                                                                    |
| An operator lost their signing key                                              | `operator account disable` for that handle, then add a replacement by the two-person add procedure.                                                                                                                                                 |
| An operator may be compromised                                                  | `operator account disable --handle <h>` (also ends their dashboard sessions at once), then review `operator_audit` and run `operator audit-verify`.                                                                                                 |
| `OPERATOR_MFA_KEY` rotation                                                     | Set the old value as `OPERATOR_MFA_KEY_PREVIOUS` and the new one as `OPERATOR_MFA_KEY`, restart; each operator's secret is re-encrypted on their next successful code; remove `..._PREVIOUS` after every operator has signed in once or been reset. |
| `OPERATOR_MFA_KEY` lost                                                         | No operator can sign in to the dashboard; reset every operator's credentials by the two-person reset. No business data is affected.                                                                                                                 |
| `AUTH_JWT_SECRET` rotated or leaked                                             | Replace it and restart: every business access token becomes invalid and people sign in again (refresh tokens are separate; plan the window).                                                                                                        |
| A migration went wrong                                                          | Do not use `down` in production; restore the verified backup into a scratch database, check it, then restore as the hosting plan allows, and redeploy the previous image.                                                                           |
| Wrongly locked-out operators (rate limits)                                      | Restart the API (counters are in memory) after fixing `TRUST_PROXY`.                                                                                                                                                                                |

## 9. Routine maintenance

- **Automatic:** discard details are deleted after 90 days (`DEVICE_DISCARD_RETENTION.md`). Check the logs for `device_retention_job_done`; `_job_failed` (the whole pass, with the database error code) and `_job_incomplete` (some businesses) are logged as errors. The same three names exist for `alerts`. Daily limits: `DEVICE_RECORDS_PER_USER_DAILY` (default 40), `DEVICE_RECORDS_PER_DEVICE_DAILY` (default 20), API only, optional.

- **Monthly:** operator session retention, `operator sessions prune --key <file> --older-than-days 90` (dry run first, then `--apply`), see `OPERATOR_RUNBOOK.md` section 9 and D-075.

## 10. Not covered here (open items, see the delivery report)

Email delivery of registration codes, audit-email retention and privacy (D-013), error reporting and alert routing (D-018), account export and erasure, TLS and encryption-at-rest settings on the host, a privacy notice and breach procedure. None is configured by this document.

## 11. Actions that need hosting access (none has been done or verified)

Work through these on staging first. Record evidence (date, person, command output) for each.

- [ ] **Before deploying this release:** set `DATABASE_SSL=verify-full` on the API, the worker and wherever migrations and operator commands run; remove any `sslmode` from the database URLs; set `DATABASE_SSL_CA` if the provider's certificate is privately signed. Prove it connects on staging.
- [ ] Set and review the other variables of section 2 (`APP_ENV`, `AUTH_JWT_SECRET`, `OPERATOR_MFA_KEY`, `TRUST_PROXY` with the real hop count, `API_INSTANCE_COUNT=1`, `CORS_ORIGINS`).
- [ ] Verify the database roles. As the API's role: `select rolsuper, rolbypassrls from pg_roles where rolname = current_user;` must be `false, false`, and it must not own the tables. Run the same query as the migration role and record the answer (migration 0018 exists because an ordinary owner is subject to row-level security).
- [ ] Take a backup and **restore it** (section 5). No drill has been run.
- [ ] Apply pending migrations (section 4; this release goes up to 0020).
- [ ] Deploy, and run the smoke test of section 7.
- [ ] Check that the deployed build has the audit log: `GET /audit` without a token must answer 401, not 404. On 2026-12-27 the live API answered 404: it was running an older build than `main` (its route list matched commit `67efd27`), which is why the app shows "Could not load the audit log".
- [ ] Set up monitoring and alerting: API readiness, restarts, error logs (`device_retention_business_failed`, `*_job_failed`, `*_job_incomplete`), database size and connections. Nothing is configured.
- [ ] Run the alerts worker (section 1a) and confirm its first pass in the logs.
- [ ] Confirm that the running commit is the reviewed one and that the frontend origin and API URL match.
