# Lost refresh responses: design (not implemented)

**Status: NOT APPROVED FOR IMPLEMENTATION** (2026-12-26). Nothing in step 2 is built, and it must not be
built from this text: the concerns below are unresolved and need a new design and a security review.

Current behaviour is unchanged: refresh tokens are single-use, a spent token presented again revokes the
session, and there is no grace window.

## Unresolved concerns with step 2

1. **Delayed duplicate requests.** The phone gives up on a request, asks for a new nonce and sends
   another. If the second is processed first, the first then arrives as a spent token with a stale nonce,
   which the table below treats as reuse: the session is revoked.
2. **Expired recovery nonces.** A nonce lasts 60 seconds, and a slow or sleeping host is one of the
   causes being solved. An expired or overwritten nonce on a recovery lands in the same "reuse" row. A
   valid signature with a stale nonce would need an answer that revokes nothing.
3. **Concurrent recovery requests.** A second recovery must repoint the spent token at the newest
   successor, and the design does not say how two recoveries in flight are told apart from theft.
4. **Token theft and nonce replacement.** The challenge route needs only the token and keeps one nonce
   per token, so whoever holds a copy can keep overwriting it and block the real phone, or push its
   recovery into the "reuse" row. A copied token also still works for logout.
5. **Locking and late responses.** "Lock the session first" only works if the token is read without a
   lock, the session locked, and the token then read again `FOR UPDATE`. A "lost" response can still
   arrive after a recovery; a phone that stores it presents a superseded token and is revoked, so it
   needs a rule for discarding stale responses.

## The problem

`POST /auth/refresh` spends the presented token and returns a new one. If the response never reaches
the phone (network drop, app closed, a sleeping host answering late), the phone still holds the spent
token. Its next refresh looks exactly like a stolen token being replayed, so the session is revoked
(`session.refresh_reuse_detected`) and the person signs in again. The server cannot tell the two cases
apart from the token alone. A nonce or time-based grace window does not fix this: whoever copies the
token can usually copy the nonce too.

Cost today: a forced sign-in, which needs a network. Changes queued on the phone are kept.

## Step 1: make it rarer (frontend only, no backend change)

- One refresh at a time **across tabs** (Web Locks API); the current guard covers one tab only.
- Read the stored token inside that lock, and store the new one before releasing it.
- Do not abandon a refresh on a short timeout; a slow host may still complete it.
- After a forced sign-out and sign-in, resend the queued changes.

## Step 2: recovery bound to a device key (not approved; see the concerns above)

### Key and registration

- The app creates an ECDSA P-256 key pair with WebCrypto, private key **non-extractable**, kept in
  IndexedDB.
- The public key is sent only on a request that proves who the person is (login, register, accept
  invite): optional field `devicePublicKey` (SPKI, base64url). It is stored on the session and can
  never be added or changed afterwards, so a stolen token cannot attach a key.
- Sessions without a key (existing ones, unsupported browsers) behave exactly as today.
- A session **with** a key requires a signature on **every** refresh. A copied token alone can then
  not refresh (it can still disturb the real phone: concern 4).

### Challenge and signature

- `POST /auth/refresh/challenge {refreshToken}` returns a random 32-byte nonce, valid 60 seconds, one
  outstanding per token, consumed by the next refresh. It spends nothing and answers the same shape
  for unknown tokens (nothing is stored for them). No phone clock is involved.
- Signed message, UTF-8, lines joined by `\n`:
  `afro-refresh-v1`, `base64url(SHA-256(refreshToken))`, `nonce`.
- Signature: ES256 in the raw `r||s` form WebCrypto produces (`dsaEncoding: 'ieee-p1363'` in Node).
- `POST /auth/refresh {refreshToken, nonce, signature}`.

### Server rules

Every refresh locks the **session row first**, then token rows, so ordinary and recovery requests are
serialised and cannot deadlock.

| Presented token                                    | Result                                          |
| -------------------------------------------------- | ----------------------------------------------- |
| unused, signature valid                            | normal rotation; reset the recovery count       |
| unused, signature missing or wrong (keyed session) | 401, audited, nothing spent and nothing revoked |
| spent, and every recovery condition holds          | recovery                                        |
| spent, otherwise                                   | reuse: revoke the session and audit, as today   |

Recovery conditions, all required: session live and keyed; valid signature over an unconsumed,
unexpired nonce; the token's recorded successor exists and is **unused** and not superseded; the token
was spent less than 24 hours ago; fewer than 3 recoveries since the last ordinary refresh.

Recovery: mark the successor superseded, issue a new successor (only hashes are stored, so the lost
value cannot be resent), link it, count it, and audit `session.refresh_recovered` with the session id
only. A superseded token presented later is reuse and revokes the session. That is what exposes two
holders of the same key and token.

### Storage (new migration)

- `auth_session.device_public_key text`, `auth_session.recoveries smallint not null default 0`
- `refresh_token.replaced_by_id uuid` (same business), `superseded_at`, `nonce_hash`,
  `nonce_expires_at`

### Also required

- Rate limits on the challenge and refresh routes, per IP and per token.
- OpenAPI and generated client updates; the two new audit actions in the audit allow-list.
- Rollout: backend first (the key is optional), then the frontend. No existing session is signed out.
- Tests: every row of the table; each recovery condition failing alone; concurrent recovery with
  recovery and with ordinary refresh; nonce replay and expiry; another session's and another
  business's key; logout, password change, deactivation and reset still ending keyed sessions.

### What it does not solve

- Script injected into the app can ask the key to sign while it runs, as it can already call the API.
- A session already revoked stays revoked.
- Two tabs refreshing at once must still be prevented (step 1): the second would supersede the first.
- If browser storage is cleared, key and token are both gone and the person signs in again.

## Before it could be built

Resolve the concerns above first. After step 1, count `session.refresh_reuse_detected` in the audit log during the pilot. The count
cannot separate lost responses from two-tab races or theft, so read it together with what users report.
