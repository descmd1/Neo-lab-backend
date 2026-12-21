# Platform Operator API (dashboard backend)

Decision D-071 (amends D-045 and supersedes the authentication part of D-070). Implemented in `src/modules/operator-api/`,
`src/modules/auth/operator-session.service.ts`, `src/modules/auth/operator-mfa.ts`, migration `0014_operator_web_auth`.

A **Platform Operator** is a person who runs the platform. They are not a business Owner, Manager or Attendant: operator
accounts live in their own tables (`operator_account`, `operator_credential`, `operator_session`), have no business id, and
use their own token type. A business access token never opens an operator route and an operator token never opens a
business route.

## Two ways an operator proves who they are

| Use                                                                        | Mechanism                                        | Where                 |
| -------------------------------------------------------------------------- | ------------------------------------------------ | --------------------- |
| Routine dashboard work (create, list, revoke registration invitations)     | Email + password, then TOTP; server-side session | this document         |
| Provisioning operators, Owner recovery (two operators), operator lifecycle | Ed25519 signed command line (D-045), unchanged   | `OPERATOR_RUNBOOK.md` |

## Sign-in flow

```
POST /platform/operator/auth/login {email, password}
   -> 200 {status, sessionToken, expiresAt}      status is what to do next; the token works only for that step
        password_change_required  -> POST /auth/password/change, then sign in again
        mfa_enrolment_required    -> POST /auth/mfa/enrol, then POST /auth/mfa/enrol/confirm {code}
        mfa_required              -> POST /auth/mfa/verify {code | recoveryCode}
   -> the last step returns the ACTIVE session token (it replaces the pending one)
```

MFA is mandatory: a session becomes `active` only after a valid code. All operator responses carry `Cache-Control: no-store`.

## Endpoints (all under `/platform/operator`)

Token: `Authorization: Bearer ops.<43 characters>`. Stage = which sessions the route accepts.

| Method and path                             | Stage                   | Request                                                                                                                     | Success                                                                                               | Errors                                                              |
| ------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `POST /auth/login`                          | public                  | `{email, password}`                                                                                                         | 200 `{status, sessionToken, expiresAt}`                                                               | 400, 401 `invalid_credentials`, 403 `account_deactivated`, 429, 503 |
| `GET /me`                                   | any                     | none                                                                                                                        | 200 `{operatorId, handle, displayName, stage, expiresAt, idleExpiresAt}`                              | 401                                                                 |
| `POST /auth/password/change`                | password_change, active | `{currentPassword, newPassword, code?\|recoveryCode?}`: **code or recoveryCode required once an authenticator is enrolled** | 204 (ends every session)                                                                              | 400 (`invalid_code` for a wrong code), 401, 429                     |
| `POST /auth/mfa/enrol`                      | mfa_enrolment           | none                                                                                                                        | 200 `{secret, otpauthUri}` (shown once)                                                               | 401, 503                                                            |
| `POST /auth/mfa/enrol/confirm`              | mfa_enrolment           | `{code}`                                                                                                                    | 200 `{status:'active', sessionToken, expiresAt, idleExpiresAt, recoveryCodes[10]}` (codes shown once) | 400 `invalid_code`, 401, 409, 429                                   |
| `POST /auth/mfa/verify`                     | mfa_required            | `{code}` or `{recoveryCode}`                                                                                                | 200 `{status:'active', sessionToken, expiresAt, idleExpiresAt}`                                       | 400 `invalid_code`, 401, 429                                        |
| `POST /auth/logout`                         | any                     | none                                                                                                                        | 204                                                                                                   | 401                                                                 |
| `POST /auth/sessions/revoke-all`            | active                  | none                                                                                                                        | 204                                                                                                   | 401                                                                 |
| `POST /registration-invites`                | active                  | `{email, validityDays?(1-90, default 14), note?}`                                                                           | 201 invitation + `code` (once)                                                                        | 400, 401, 429                                                       |
| `GET /registration-invites?page=&pageSize=` | active                  | none                                                                                                                        | 200 `{items[], page, pageSize, total}`                                                                | 400, 401                                                            |
| `GET /registration-invites/:id`             | active                  | none                                                                                                                        | 200 invitation                                                                                        | 400, 401, 404                                                       |
| `POST /registration-invites/:id/revoke`     | active                  | none                                                                                                                        | 200 invitation (`REVOKED`)                                                                            | 400, 401, 404, 409, 429                                             |

Invitation: `{id, email, status: UNUSED|USED|EXPIRED|REVOKED, note, issuedBy, createdAt, expiresAt, usedAt, revokedAt}`.

## Sessions and expiry (configurable, defaults shown)

- Token: `ops.` + 256 random bits; only its SHA-256 is stored. Rotated at each stage change.
- Pending stages (`password_change`, `mfa_enrolment`, `mfa_required`): 5 minutes (`OPERATOR_CHALLENGE_MINUTES`).
- Active: 15 minutes idle (`OPERATOR_SESSION_IDLE_MINUTES`, each request extends it), 8 hours hard limit (`OPERATOR_SESSION_MAX_HOURS`).
- Dead sessions are removed only by the signed command `operator sessions prune` (90-day policy, D-075); the application cannot delete them.
- Every request re-checks the database: session not revoked or expired, operator still `active`. Logout, `revoke-all`,
  a password change, a credential reset and disabling an operator all take effect on the next request.

## Security properties

- Passwords: Argon2id via the same `PasswordService` as business users; same password policy; temporary passwords must be changed.
- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) via the `otpauth` library. Each 30-second step works once (`operator_credential.totp_last_step`);
  one step of clock drift accepted. Secret stored AES-256-GCM encrypted, bound to the operator id, with `OPERATOR_MFA_KEY`
  (32 random bytes, base64) which is **not** in the database. This does not protect against a fully compromised application
  server, which holds both key and ciphertext.
- Recovery codes: 10 one-time codes, only SHA-256 stored, each works once. **Signing in with a recovery code forces re-enrolment**: the code is consumed, the old authenticator and every remaining recovery code are discarded, the session becomes `mfa_enrolment_required`, and confirming a new authenticator issues 10 new codes. (A recovery code used to authorise a password change is consumed but does not discard the authenticator.)
- Brute force: the shared `RateLimitService` (per account+address with progressive delays, per account, per address) plus five wrong MFA
  codes end the pending session. Limits are in memory: **one API instance only**; shared limiting is needed before scaling out.
- Audit: every sign-in event and every invitation create/revoke writes an `operator_audit` row in the **same transaction** as the action
  (no audit row, no action). These rows are unsigned (the application holds no operator key); the command line's rows stay signed.
  Metadata never contains a password, code, token or secret.
- Database access of the application role (migrations 0013 and 0014): read operator public identity and credentials; update credential/session
  state; insert audit rows only for the listed actions; insert/revoke invitations. It cannot create or delete credentials, read the audit, or edit accounts.
- A deferred trigger refuses to commit an invitation or revocation without its audit row (consistency guarantee; it does not stop a compromised application
  from writing both rows).

## Configuration

| Variable                                                                                    | Meaning                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPERATOR_MFA_KEY`                                                                          | base64 of 32 random bytes. **Unset = operator sign-in answers 503.** Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` and keep it in the host's secret store, never in the repository or the database. |
| `OPERATOR_MFA_KEY_PREVIOUS`                                                                 | the old key, only while rotating (see the runbook)                                                                                                                                                                                                |
| `OPERATOR_SESSION_IDLE_MINUTES`, `OPERATOR_SESSION_MAX_HOURS`, `OPERATOR_CHALLENGE_MINUTES` | session lifetimes                                                                                                                                                                                                                                 |

## Resetting another operator's credentials (D-072)

There is deliberately **no HTTP endpoint that creates or resets an operator or their credentials**. It needs two distinct operators through the signed command line (`OPERATOR_RUNBOOK.md` section 8): request, approval by a different operator, then the target claims it once with their own key. Both operators and the target are on the signed audit.

## Registration invitation rules (unchanged)

256-bit random code `reg.<43 chars>`, SHA-256 stored in `registration_invite.token_hash`, bound to one email, 14 days by default (1 to 90),
single use, revocable while unused, shown only in the create response. Redemption is `POST /auth/register` (`OnboardingService.register`), one
transaction. No email is sent: the operator copies the code and shares it privately. If a code is lost, create a new invitation and revoke the old one.

## Removed in D-071

The signed-HTTP scheme of D-070 (`X-Operator-*` headers, `GET /platform/operator/identity/:fingerprint`, `src/operator/http-signing.ts`) was never merged or pushed and is gone.
