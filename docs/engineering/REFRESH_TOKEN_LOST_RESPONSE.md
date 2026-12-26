# Lost refresh responses: recommendation (not implemented)

Status: proposal, 2026-12-26. No code changed. The owner decided not to add a grace window.

## What happens

`POST /auth/refresh` spends the presented token and returns a new one. If the response never reaches the phone (network drop, app closed, timeout, a sleeping host answering late), the phone still holds the spent token. Its next refresh looks exactly like a stolen token being replayed: the session is revoked (`session.refresh_reuse_detected`) and the person must sign in again. This is the intended security behaviour, and the server cannot tell the two cases apart from the token alone.

Cost to the user: a forced sign-in, which needs a network. Queued offline changes are kept by the sync engine (a 401 leaves them queued).

## Step 1: make it rarer (frontend only, recommended for the pilot)

- One refresh at a time **across tabs** (for example the Web Locks API); today the single-flight guard covers one tab, and two tabs can spend the same token.
- Re-read the stored token inside that lock before sending, and store the new one before releasing it.
- Do not abandon a refresh on a short timeout; a slow host may still complete it.
- On sign-in after a forced sign-out, keep and resend the queued changes.

No change to the backend or to reuse detection.

## Step 2: if pilot logs show it still happens (backend and frontend)

Bind rotation to a key that cannot be copied off the device:

1. At sign-in the app creates a **non-extractable** WebCrypto signing key and registers its public half with the session.
2. Each refresh is signed with it (over the token, a fresh timestamp and the request's purpose).
3. A spent token is accepted again only when **all** hold: a valid signature from that session's key, the token it was exchanged for has **never been used**, and a short time limit has not passed. The server then revokes the unused successor and issues a new one (it stores hashes only, so it cannot resend the same value).
4. Anything else remains reuse: revoke and audit, as today.

A stolen token alone still cannot be replayed. What remains: malicious script running in the app can ask the key to sign while it runs, as it can already call the API. It needs a migration (public key on the session), a frontend change, and its own security review and tests. A nonce or time-based grace window without a device key is **not** recommended: whoever copies the token can usually copy the nonce too.

How to decide: count `session.refresh_reuse_detected` audit entries during the pilot.
