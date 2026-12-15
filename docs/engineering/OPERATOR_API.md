# Platform Operator API (registration invitations over HTTP)

Decision D-070. Lets a **Platform Operator** (not an Owner, Manager or Attendant) issue, list and
revoke registration invitations from a browser console instead of the `operator` command. The
existing invitation (format `reg.<256-bit secret>`, bound to one email, 14 days by default and 1 to 90
at most, single use, only the SHA-256 stored) is unchanged and the CLI still works.

## Endpoints

| Method and path                                               | Purpose                                                                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GET /platform/operator/identity/:fingerprint`                | Public: operator id, handle and name for an **active** key (needed to build the signed text). 404 otherwise. |
| `POST /platform/operator/registration-invites`                | Generate. Body `{ id, email, validityDays?, reason?, note? }`. 201 with the code **once**.                   |
| `GET /platform/operator/registration-invites?page=&pageSize=` | List, newest first (pageSize up to 100). Never a code or hash.                                               |
| `GET /platform/operator/registration-invites/:id`             | One invitation.                                                                                              |
| `POST /platform/operator/registration-invites/:id/revoke`     | Revoke an unused, unexpired invitation (409 otherwise, 404 if unknown).                                      |

Status is `UNUSED`, `USED`, `EXPIRED` or `REVOKED`. A business sign-in token is ignored on these routes.

## Authentication: one Ed25519 signature per request

The operator's private key never leaves their machine. Four headers on every privileged request:

- `X-Operator-Fingerprint`: SHA-256 of the public key, hex (shown in the key file).
- `X-Operator-Timestamp`: ISO-8601 with milliseconds (`2026-12-15T10:00:00.000Z`); accepted within 2 minutes of the server clock.
- `X-Operator-Nonce`: a fresh random UUID.
- `X-Operator-Signature`: base64 Ed25519 signature of the text below.

Signed text = canonical JSON (keys sorted, no spaces) of the operator audit record:

```
{ v: 1, nonce, at: <timestamp>, action, reason, outcome: "success", operatorId,
  coOperatorId: null, businessId: null, targetUserId: null, channel: null, requestId: null,
  metadata: { http: "<METHOD> <path and query as sent>", ...fields } }
```

| Operation | `action`                               | `reason` (default)                                                              | `fields`                                                                                                                                                   |
| --------- | -------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| create    | `operator.registration_invite_created` | body `reason` or "Registration invitation issued through the operator console"  | `registrationInviteId`, `boundEmail`, `note` (body `note` or "Issued through the operator console"), `validityDays`, `expiresAt` (= timestamp + days, ISO) |
| revoke    | `operator.registration_invite_revoked` | body `reason` or "Registration invitation revoked through the operator console" | `registrationInviteId`                                                                                                                                     |
| list      | `operator.registration_invites_listed` | "Registration invitations read through the operator console"                    | none                                                                                                                                                       |
| detail    | `operator.registration_invite_viewed`  | same as list                                                                    | `registrationInviteId`                                                                                                                                     |

Reference implementation: `src/operator/http-signing.ts`. The server rebuilds this text from the request
itself and verifies it against the registered public key; in **one transaction** it then stores the signed
audit row (a signature can be stored once, so a replay is refused) and performs the operation. If either
fails, neither is kept. The signed text is the same one `operator audit-verify` re-checks.

Bound to the signature: the operator, the method and path (and query), every field of the operation
(email, days, id, reason, note) and the time. A signature cannot be reused for another operation, body or page.

## Database access (migration `0013_operator_api`)

The API runs as the ordinary application role. It may: read operator public identity columns; insert an
audit row **only if** it is signed, successful, one of the four actions above and for an active operator
(row-level policy); insert a bound, attributed invitation; set `revoked_at` (never clear it: trigger).
It still cannot read the audit, change accounts, delete or extend invitations, or see operator requests.

## Limits

- The database cannot verify a signature, so a compromised application could insert an invitation row
  without its audit row (it cannot forge a signed audit row). `operator audit-verify` checks signed rows only.
- No email is sent. The operator copies the code and shares it through an approved channel.
- Failed requests are throttled per address and key; 429 when exceeded.
