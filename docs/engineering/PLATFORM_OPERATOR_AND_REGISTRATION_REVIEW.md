# Platform Operator authentication and business registration: investigation and plan

> Historical investigation (2026-12-16). Its recommended option B was approved and implemented as D-071; see `OPERATOR_API.md`, `OPERATOR_RUNBOOK.md` section 8 and `PLATFORM_OPERATOR_FRONTEND_API_HANDOVER.md` for the current state.

Status: investigation and proposal only. Nothing in this report has been implemented. Written 2026-12-16.
Legend: **VERIFIED** = read in the code or run; **PROPOSED** = not built; **OPEN** = needs a decision; **RISK** = security concern.

## 1. Repository state (VERIFIED)

| Item                  | Value                                                                                                |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| Backend branch / HEAD | `feature/platform-operator-registration-invites` / `d358ba2` (parent `ffbc1af` = `main`)             |
| Backend working tree  | clean before this report; this file is the only new, uncommitted file                                |
| Recovery tag          | `backup/pre-operator-invites-ffbc1af` exists                                                         |
| Frontend clone        | `C:\Users\USER\Neo-lab-frontend`, branch `feature/operator-registration-invites`, working tree clean |

**Ownership disclosure (RISK, process).** In the previous task I edited the frontend clone and made a **local** commit `464610b` on that branch (operator console, `@noble/hashes` dependency, tests, a local E2E spec). It was never pushed. Under the ownership boundary you have now set, that work is not ours to deliver. I have not touched it again. Recommendation: leave it unpushed; keep it only as a reference implementation of the signing contract, or delete the branch yourself. Your call; I will not change it without instruction.

## 2. Current Platform Operator architecture (VERIFIED)

Two entry points to the same operator identity system:

1. **CLI** `pnpm operator ...` (`scripts/operator.ts` -> `src/operator/commands.ts`), run with the schema-owner database credential (`MIGRATION_DATABASE_URL`).
2. **HTTP API** `/platform/operator/*` (`src/modules/operator-api/`), run as the ordinary application database role (migration `0013_operator_api`).

**Where Ed25519 lives**

| Concern                                                                                 | File / function                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Key generation, encrypted key file (scrypt + AES-256-GCM), sign, verify, canonical JSON | `src/operator/keys.ts`: `generateOperatorKey`, `encryptOperatorKey`, `decryptOperatorKey`, `signText`, `verifyText`, `canonicalJson`                                                                           |
| Operator accounts (public key + fingerprint only; never deletable, only disableable)    | table `operator_account`, migration `0006_operator_identity.up.sql`, trigger `operator_account_guard`                                                                                                          |
| CLI authentication (key must sign a fresh challenge and match an **active** account)    | `authenticate()` in `src/operator/commands.ts`                                                                                                                                                                 |
| Signed audit rows (`signed_payload`, `signature`, unique index)                         | `record()` and `auditPayload()` in `commands.ts`; table `operator_audit`; re-verification `verifyOperatorAudit()` (`operator audit-verify`)                                                                    |
| Two-person owner recovery and operator-add requests (both parties sign)                 | `operator_request` table; `requestOwnerRecovery`, `approveOwnerRecovery`, `requestAddOperator`, `approveAddOperator` in `commands.ts`; DB trigger `operator_request_guard`, CHECK `decided_by <> requester_id` |
| HTTP request authentication                                                             | `OperatorApiService.signed()` / `authorize()` in `operator-api.service.ts`; wire contract `operator-signing.ts`; reference client `src/operator/http-signing.ts`                                               |
| Access kind                                                                             | `OperatorSigned()` / `{kind:'operator'}` in `src/platform/http/access.ts`; `AccessGuard` lets these routes through and the handler verifies the signature                                                      |

**How an operator is identified over HTTP.** Four headers (`X-Operator-Fingerprint/Timestamp/Nonce/Signature`). The server looks the operator up by fingerprint, requires `status = 'active'`, rebuilds the signed audit text from the request (method, path+query, operation fields, nonce, time) and verifies the signature against the **registered** public key.
**Replay protection.** The signature is stored in `operator_audit.signature`, which has a unique index (`operator_audit_signature_unique`, migration 0006). A second use of the same signed request hits a unique violation (23505) -> 401. A 2-minute time window (`SIGNATURE_WINDOW_MS`) bounds how long a captured request is usable.
**Disabled operators.** `authorize()` refuses `status <> 'active'`; the 0013 insert policy on `operator_audit` also requires an active operator. Disabling is permanent (trigger).
**Endpoints needing a signature:** all five `/platform/operator/*` routes except `GET .../identity/:fingerprint` (public, returns operator id/handle/display name for an active key).
**Provisioning today:** `operator keygen` (interactive passphrase), then `operator account bootstrap --handle --name --public-key --fingerprint --reason` (owner DB credential; only moment a shared credential suffices; closed once two operators exist), later operators by two-person `request-add`/`approve-add` (`OPERATOR_RUNBOOK.md` section 6).

### Important: Ed25519 was an approved requirement (D-045), and passwords were considered and rejected

`DECISION_LOG.md` D-045 (2026-12-06, "approved requirement; implemented"): _"typed names are not proof of identity; two-person recovery must involve two genuinely distinct, independently authenticated operators; the shared database-owner credential is not identity."_ The mechanism (Ed25519) was chosen by the engineer and approved by instruction. D-045 lists the alternative _"passwords or TOTP per operator (the secret would have to be stored where the database credential can read it, so the database credential would again be identity)"_ as **not chosen**. D-043(a) requires two-person owner recovery, never bypassed.

So the requirement is "independently authenticated, non-repudiable operator identity", not "Ed25519" by name. Changing the mechanism is allowed, but it **supersedes D-045** and needs your explicit decision, and the consequences below must be accepted knowingly.

## 3. Recommended simplified architecture (PROPOSED, OPEN: needs your decision)

### What is gained and lost by moving to password + MFA

| Property                                               | Ed25519 signatures (now)                                                                      | Password + TOTP (proposed)                                                                                 |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Operator holds a secret the server never sees          | Yes (private key)                                                                             | No: server verifies a password and stores a TOTP secret it must be able to read                            |
| Database-credential holder can impersonate an operator | Can insert their own operator row (runbook section 7), but `audit-verify` flags unsigned rows | Can overwrite a password hash and TOTP secret; nothing on the server proves who acted                      |
| Audit rows independently verifiable later              | Yes (signature per row)                                                                       | No: rows are server-written assertions                                                                     |
| Two-person approval cryptographically evidenced        | Yes (both sign)                                                                               | Only "server says operator A and B were logged in"                                                         |
| Usability / frontend work                              | Key file + scrypt in browser (heavy)                                                          | Standard login form                                                                                        |
| Reuses existing code                                   | Already built and tested                                                                      | `PasswordService` (Argon2id via `node:crypto`), `RateLimitService`, `jose` tokens, `AuditService` patterns |

### Options

- **A. Keep Ed25519 everywhere (status quo).** Strongest; heavy for a browser. Frontend developer needs WebCrypto Ed25519 + scrypt (reference: `src/operator/http-signing.ts`, `OPERATOR_API.md`).
- **B. Hybrid (RECOMMENDED if you want simplicity).** Password + TOTP sessions for the **web console, invitation create/list/revoke only**; keep Ed25519 signing for the **high-risk, rare, CLI-only** actions (owner recovery, adding/disabling operators), where non-repudiation matters most and no browser is involved. Smallest change that gives a conventional login without discarding D-043/D-045 where they matter.
- **C. Password + MFA for everything.** Simplest uniform model, but weakens owner recovery evidence and requires rewriting the CLI two-person flow, `operator_request` signatures and `audit-verify`. Needs an explicit decision superseding D-043/D-045.

### Shape of the design for B (and the web part of C)

1. **Identity:** keep `operator_account` (id, handle, status, never deleted) and add credential storage (see section 8). A business Owner is never an operator: operator accounts are a separate table with no `business_id`, and the guard rejects business tokens (verified by `operator-api.test.ts`).
2. **Password:** reuse `PasswordService.hash/verify` (Argon2id, `src/modules/auth/password.service.ts`), `assertPasswordPolicy`, `verifyAgainstDummy` for constant-time unknown-account handling.
3. **MFA:** TOTP (RFC 6238). **No MFA code or library exists today** (searched `src`, `package.json`, `migrations`). Needs one small dependency or a ~50-line HMAC-SHA1 implementation, plus encrypted-at-rest storage of the TOTP secret (key from config), one-time recovery codes (hashed like registration codes), and a replay guard (last accepted time-step per account).
4. **Session:** a separate token type so business tokens can never work on operator routes and vice versa: distinct audience (e.g. `afro-operator-api`) and a separate `operator_session` table checked on every request (like `SessionService.authenticate` re-reads state each time) so logout and disabling take effect immediately. Short access TTL (<= 15 min) and a hard session cap (e.g. 8 h); no long-lived refresh for operators.
5. **Step-up:** require a fresh TOTP (<= 5 min old) for create/revoke, not for list.
6. **Authorisation:** one operator role (`platform_operator`) is enough now; keep the schema ready for read-only operators.
7. **Audit:** reuse the operator audit table for create/revoke/login/failed login/logout; an audit-write failure must fail the operation (the same transaction pattern as today).
8. **Brute force:** `RateLimitService.assertSignInAllowed/recordSignInFailure` per account+IP and per IP (in-memory, single instance, D-030); lock after N failed MFA attempts.
9. **Recovery of operator credentials:** by another active operator (two-person, as for adding operators) or CLI with the owner credential; never self-service by email.

### First Platform Operator account (PROPOSED; no new command invented here)

Existing infrastructure: `operator account bootstrap` (owner DB credential, registers the public key) and, for later operators, two-person request/approve. For password+TOTP the bootstrap would extend that **existing** command family so that the first operator's initial credential is set by someone holding the database-owner credential on the server side, with a one-time enrolment secret shown once on the terminal and TOTP enrolment completed at first login. There must be **no HTTP endpoint that creates an operator** (and none exists today). Exact command names/flags are a design task for the implementation step and need your approval first.

## 4. Existing registration-invitation implementation (VERIFIED)

| #   | Question                          | Answer (file / function)                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Which service generates the code? | `RegistrationInviteService.issue()` (`src/modules/tenancy/registration-invite.service.ts`) for HTTP; `createRegistrationInvite()` (`src/operator/commands.ts`) for the CLI. Both call `generateRegistrationCode()`                                                                                                                                                                                              |
| 2   | Random secret                     | `generateRegistrationCode()` in `src/modules/tenancy/registration-code.ts`: `randomBytes(32)` (256 bits)                                                                                                                                                                                                                                                                                                        |
| 3   | Format                            | `reg.` + 43 base64url characters (`REG_RE = /^reg\.([A-Za-z0-9_-]{43})$/`)                                                                                                                                                                                                                                                                                                                                      |
| 4   | Hash stored                       | `hashCode(code)` (SHA-256 hex, `src/modules/auth/codes.ts`) in `registration_invite.token_hash` (CHECK `^[0-9a-f]{64}$`, UNIQUE)                                                                                                                                                                                                                                                                                |
| 5   | Email                             | `registration_invite.bound_email` (lower-case; mandatory: CHECK `registration_invite_email_required`, migration 0006)                                                                                                                                                                                                                                                                                           |
| 6   | Validity                          | `expires_at`; default 14 days                                                                                                                                                                                                                                                                                                                                                                                   |
| 7   | Configurable                      | Yes, 1 to 90 days: HTTP `validityDays` (`CreateRegistrationInviteDto`, re-checked in `issue()` via `MIN/MAX_INVITE_DAYS`); CLI `--days`                                                                                                                                                                                                                                                                         |
| 8   | Revocation                        | `revoked_at`. HTTP `RegistrationInviteService.revoke()` (unused and unexpired only; 404 unknown, 409 not eligible); CLI `revokeRegistrationInvite()`. Trigger `registration_invite_revoke_guard` (0013) forbids un-revoking                                                                                                                                                                                     |
| 9   | Reuse prevention                  | `consume()` is one atomic `UPDATE ... WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > now`; zero rows -> `invalid_code`. CHECK `used_at IS NULL OR revoked_at IS NULL`                                                                                                                                                                                                                            |
| 10  | Two simultaneous redemptions      | One UPDATE wins; the other gets 0 rows. Test: `registration.test.ts` "two people racing with the same code: exactly one business is created" (loser may be 400/409/410)                                                                                                                                                                                                                                         |
| 11  | Registration fails halfway        | Everything after the pre-check runs in one `db.withBusiness` transaction in `OnboardingService.register()`: business insert, `consume()`, owner insert, session start, audit. Any throw rolls all back, including the code spend. Tests: weak password does not spend the code; duplicate email does not spend it. **Gap:** no test forces a failure _after_ `consume()` to prove the rollback (see section 11) |
| 12  | Different email                   | Refused. `check()` requires `bound_email === email` else `invalid_code`; the database also forbids a null binding                                                                                                                                                                                                                                                                                               |
| 13  | Plaintext stored/logged?          | Not stored (only `token_hash`; `registration.test.ts` and `operator-api.test.ts` assert the code appears in no row or audit row). Not logged: request bodies are not logged (`bootstrap.ts` logs method and path without query), `operator-api.service.ts` logs only a fixed refusal string, and the audit `metadata` holds ids/email/expiry, never the code                                                    |
| 14  | Retrievable again?                | No. Returned once in the create response (`CreatedRegistrationInviteDto.code`); list/detail never select `token_hash` (`INVITE_COLUMNS`)                                                                                                                                                                                                                                                                        |
| 15  | Unauthorised creation             | HTTP: signature of an active operator over the exact request, row-level policy + column grants (0013). CLI: owner DB credential plus an operator key. The runtime role cannot create an invite without an `operator_account` id (FK + CHECK)                                                                                                                                                                    |

**Residual RISK:** the database cannot verify signatures, so a compromised app server could insert an invitation row without a matching audit row (it cannot forge a signed audit row). Documented in `OPERATOR_API.md`. A deferred constraint trigger requiring a matching audit row would close it (PROPOSED, needs care with CLI tests that insert directly).

## 5. How a new owner receives the code (VERIFIED)

- **Manual copy-and-share only.** The HTTP create response (or CLI stdout) returns the plaintext once; the operator shares it out of band.
- **No email delivery exists:** no provider, template, queue, retry or delivery status anywhere in `src`/`package.json`. No resend: to replace a code you create a new invitation (and may revoke the old one).
- The frontend hint text says "We send you this code" (`AuthScreen.tsx`); that wording is only accurate if a human sends it.

**Staged approach (PROPOSED).**

- _Stage 1 (works today):_ operator creates, copies, shares. Add only: optional resend = revoke + create. No schema change needed.
- _Stage 2:_ an `EmailPort` (interface) with a provider adapter chosen by you (hosting is Render; no provider approved). Send the invitation at creation **without storing the plaintext**: the code exists in memory only for the send and the one-time response; add `email_status` / `email_sent_at` / `email_error` columns (migration) so failures are visible and "resend" simply issues a new code. Do not add a provider without your approval.
- The current backend supports Stage 1 safely now and Stage 2 without redesign, because the code is already generated server-side in one place (`issue()`).

## 6. Business registration / redemption flow (VERIFIED)

1. Endpoint: **`POST /auth/register`** (`OnboardingController.register`, public, `@ApiErrors(400, 409, 410, 429)`).
2. Fields (`RegisterDto`): `registrationCode`, `businessName` (<=200), `currency` (one of `SUPPORTED_CURRENCIES`), `timezone` (IANA), `ownerName`, `email`, `password`, optional `deviceId`, `deviceLabel`.
3. Order in `OnboardingService.register()`: IP rate limit (`hitIp('register')`) -> `RegistrationInviteService.check(code, email)` (read-only, before any other work, so a stranger learns nothing, not even whether an email exists) -> password policy -> friendly "email exists" check (only after a valid code) -> Argon2id hash -> single transaction: insert `business`, `consume()` the code, insert `app_user` with `role='owner'`, `SessionService.start`, audit `business.registered` (`metadata.registrationInviteId`).
4. First user is the OWNER by construction; unique index `app_user_one_owner_per_business` (`WHERE role='owner'`, migration 0001) makes a second Owner impossible. Managers/attendants are added only through staff invites (`InviteService`), not registration.
5. Check outcomes (`check()`): malformed, unknown, revoked or wrong-email -> `invalid_code` (400); already used -> `code_used` (410); expired -> `code_expired` (410). Order note: used/expired are reported before the email comparison, so someone holding a used/expired code learns its state regardless of email (minor).
6. Success: 201 `RegisterResponseDto` (tokens, `user`, `business`).
7. Email verification: **not implemented** (the invitation binding to the operator-typed email is the only control).

**Errors the frontend must handle on registration:** 400 `validation_failed` (with `details[]`), 400 `invalid_code`, 400 password policy errors, 409 `conflict` (email already registered; only for holders of a valid code), 410 `code_used`, 410 `code_expired`, 429 `rate_limited`, 5xx.

## 7. Database and migration implications

- Existing: `0004` (tables), `0006` (identity, mandatory email, operator columns), `0013_operator_api` (policies, trigger; column grants in `grantRuntimeRole`).
- Option B/C adds (PROPOSED): `operator_credential` (password hash, TOTP secret ciphertext, recovery-code hashes, `mfa_enrolled_at`, last accepted time-step), `operator_session` (id, operator id, created/expires/revoked, last step-up time), and operator audit actions for login/logout/failed login. Each is a migration needing review before it is applied (your standing rule).
- Rollback: new tables are additive; `0013` and any new migration have tested `down` files (`migrations.test.ts` up/down/up identity test).
- If Option C removes the signed model, `operator_request`/`operator_audit` signature columns and `operator audit-verify` would need an explicit retirement plan; do not drop them in the first step.

## 8. Security concerns and recommendations

1. **RISK (central):** moving operator identity to server-held secrets removes the "database credential is not identity" property D-045 was written to protect. Mitigation: Option B (keep signatures for recovery/lifecycle), encrypt the TOTP secret with an application key held outside the database, alert on operator-table writes.
2. **RISK:** operator brute force. In-memory limiter only (single instance, D-030); add per-account lockout in the database for operators.
3. **RISK:** TOTP replay inside the 30 s window; store the last accepted step.
4. **RISK:** invitation created with no audit row (section 4). Fix with a deferred constraint trigger (PROPOSED).
5. **RISK:** `GET /platform/operator/identity/:fingerprint` is public (confirms a fingerprint belongs to an active operator). Not needed at all in the password model; remove with the signing flow.
6. Separate token audience/secret for operator sessions; operator routes must reject business tokens and the reverse (tested for the current signed model).
7. Keep the plaintext code out of logs/errors/metrics; keep the one-time response `Cache-Control: no-store` (PROPOSED: not currently set explicitly).
8. Owner-recovery stays two-person and signed regardless of option.
9. Registration-code entropy and storage are already strong; no change recommended.

## 9. Required backend changes (PROPOSED, by option)

- **Option A:** none.
- **Option B:** operator credential + session tables; `OperatorAuthService` (login, TOTP verify/enrol, logout); `OperatorSessionGuard` replacing signature checks on the three invitation routes; step-up check; audit actions; rate limiting; enrolment/bootstrap tooling; keep `/platform/operator/registration-invites*` paths and response shapes unchanged so a frontend built to them keeps working; retire only the `X-Operator-*` header requirement and the `identity` route for those paths.
- **Option C:** B plus reworking the CLI recovery flow, `operator_request` evidence and `audit-verify` (largest, highest risk).
- **Independent of the option:** `Cache-Control: no-store` on code responses; deferred "no invite without audit" trigger; email port (Stage 2); optional test for post-`consume()` rollback.

## 10. Required tests (gaps marked)

Already present (VERIFIED): `operator-api.test.ts` (28 `it`s: invalid/forged/stale/replayed signatures, disabled operator, business Owner token refused, cross-operation signature reuse, 1-90 days, email normalisation and binding, hash-only storage, revoke, expired, audit-failure rollback both directions, rate limit, database role boundary), `registration.test.ts` (missing/wrong/expired/reused/revoked/mis-addressed codes, race, weak-password no-spend), `rbac.test.ts` (route classification), `log-privacy.test.ts` (canary secrets), tenant isolation suites, cost redaction.

Needed for B/C (PROPOSED): wrong operator password; disabled operator login; missing/invalid/replayed MFA; expired and revoked operator session; Owner, Manager, Attendant each refused on operator routes (Owner exists today for signatures; Manager/Attendant to add); operator token refused on business routes; step-up required; lockout after repeated failures; unauthorised creation; code tampering (single-character mutation) -> `invalid_code`; second-OWNER attempt rejected by the unique index (direct DB test); **failure injected after `consume()` rolls back business, owner and code spend (GAP)**; code and password absent from logs after operator flows (extend canaries); audit failure aborts the operation (exists for the signed model; repeat for sessions); migration up/down for new tables; OpenAPI drift tests.

## 11. OpenAPI and generated client (PROPOSED)

Option A: none. Option B/C: add `POST /platform/operator/auth/login`, `/auth/mfa/verify`, `/auth/mfa/enrol` (first login), `/auth/logout`; add a bearer security scheme for operator tokens (the existing unit tests pin the bearer scheme to business routes, so they must be updated deliberately); regenerate `openapi/openapi.json` and `clients/typescript/schema.d.ts` (`pnpm openapi:generate`, `pnpm client:generate`; drift checked by `openapi:check` / `client:check`). Exact paths above are proposals, not existing endpoints.

## 12. Frontend developer API handover

Frontend owner: the other developer. We deliver the contract only.

### Exists today (VERIFIED)

| Function          | Endpoint                                                                      | Auth                           | Request                                                                                  | Success                                                                                                                        | Errors                                                                             |
| ----------------- | ----------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Create invitation | `POST /platform/operator/registration-invites`                                | operator signature (4 headers) | `{ id (uuid v4, client-chosen), email, validityDays? 1-90, reason? <=500, note? <=200 }` | 201 `{ id, email, status:'UNUSED', note, issuedBy, createdAt, expiresAt, usedAt:null, revokedAt:null, code }` (code only here) | 400 validation, 401 signature/replay/stale/unknown/disabled, 409 duplicate id, 429 |
| List              | `GET /platform/operator/registration-invites?page=&pageSize=` (pageSize<=100) | signature                      | none                                                                                     | 200 `{ items[], page, pageSize, total }`, newest first                                                                         | 400, 401, 429                                                                      |
| Detail            | `GET /platform/operator/registration-invites/:id`                             | signature                      | none                                                                                     | 200 invitation (no code)                                                                                                       | 400 non-uuid, 401, 404, 429                                                        |
| Revoke            | `POST /platform/operator/registration-invites/:id/revoke`                     | signature                      | `{ reason? }`                                                                            | 200 invitation with `status:'REVOKED'`                                                                                         | 401, 404 unknown, 409 used/revoked/expired, 429                                    |
| Redeem (public)   | `POST /auth/register`                                                         | none (IP rate-limited)         | see section 6                                                                            | 201 tokens + `user` + `business`                                                                                               | see section 6                                                                      |
| Operator identity | `GET /platform/operator/identity/:fingerprint`                                | public                         | none                                                                                     | 200 `{ operatorId, handle, displayName }`                                                                                      | 404, 429                                                                           |

Status values: `UNUSED`, `USED`, `EXPIRED`, `REVOKED`. Signature contract: `docs/engineering/OPERATOR_API.md`; reference implementation `src/operator/http-signing.ts`; byte-exact fixtures exist only in the local, unpushed frontend branch `464610b`.

### Does not exist (must be built before a password-based console)

Operator login, MFA enrolment/verification, operator logout/session revocation, operator token handling, email delivery of codes. Until then the only operator authentication available to a browser is the signature scheme above.

## 13. Risks and rollback

- Rollback for anything proposed: additive migrations with `down` files; the invitation routes keep their shape, so reverting auth only swaps the guard.
- Rollback of the current feature: revert commit `d358ba2` and run migration `down` for `0013_operator_api` on non-production databases only (the CLI path is unaffected by 0013).
- Risk of doing nothing: none to existing security; the cost is a heavy browser integration for the frontend developer.

## 14. Completed, incomplete, proposed

- **Completed (VERIFIED):** invitation generation/list/detail/revoke over HTTP with signature auth, signed audit in the same transaction, replay protection, hash-only storage, email binding, single-use atomic redemption, owner-per-business uniqueness, CLI unchanged, tests, OpenAPI and client.
- **Incomplete:** no operator login/MFA/session; no email delivery; no "invite requires audit row" database guarantee; no test for failure after `consume()`; no `no-store` on code responses; operator rate limiting is in-memory (single instance).
- **Proposed:** sections 3, 5, 9, 10, 11.
- **Open decisions for you:** (1) A, B or C (supersedes D-045 for B/C); (2) approve TOTP and its secret-storage approach; (3) email provider and timing; (4) what to do with the local frontend commit `464610b`.
