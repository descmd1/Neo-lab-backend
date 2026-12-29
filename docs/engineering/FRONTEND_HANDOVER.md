# Frontend handover: work owned by the frontend (2026-12-26)

For the developer of the PWA. Based on frontend commit `2877b56` and backend branch `feature/final-backend-completion` (not yet merged or deployed). Operator dashboard contract: `PLATFORM_OPERATOR_FRONTEND_API_HANDOVER.md`.

## Before the pilot: hide what the backend does not have

| Item               | What to do                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Activity screen    | `GET /activity` is not built (deferred). Hide the screen and its menu entry.                                                                                                    |
| Push notifications | No notification provider exists (deferred). Do not offer "turn on notifications" or say push alerts will arrive. In-app alerts (`GET /alerts`) work when the worker is running. |

## Required changes, in order of importance

**Section 1 is a condition for deploying this backend.** It newly refuses a duplicate product name, and the current app then deletes the product from the phone and loses the sales queued for it.

File names refer to frontend commit `2877b56`.

### 1. A refused new product must not disappear

What happens today: a 409 on `product.create`, or any entry in `rejected` from `products.createMany` (200), makes `lib/sync/engine.ts` delete the product from the phone. Sales already queued for it are then refused ("Product does not exist on the server"). The outbox keeps both, but there is no way to rename, and "Try again" fails while the name is taken.

The app must:

1. **Keep the rejected product locally**, marked as "needs attention". Remove the `products.delete` / `bulkDelete` in the rejection branch.
2. **Keep its dependent sales and every other queued event** (stock-in, spoilage, adjustment, count, unit changes). Do not send events whose product is still refused; hold them, in order, until it is resolved. Events for other products carry on.
3. **Never remove a refused or pending product during a pull**, full or delta. Today a full pull protects only products with a _pending_ mutation; rejected ones must be protected too.
4. **Offer the two ways out below.** No automatic choice.

The response to act on:

```json
{
  "code": "conflict",
  "message": "A product with this name already exists.",
  "requestId": "...",
  "details": [
    {
      "field": "name",
      "rule": "duplicate_name",
      "message": "A product with this name already exists.",
      "existingProductId": "..."
    }
  ]
}
```

Branch on `details[0].rule`, never on the message. The same shape comes from `PATCH /products/{id}` (rename) and `POST /products/{id}/restore`.

**A taken code or barcode.** `POST /products` answers 409 `conflict` with `details[0]` `{ "field": "sku", "rule": "duplicate_sku" }` or `{ "field": "barcode", "rule": "duplicate_barcode" }`, without `existingProductId`. Deleted products keep their codes. Let the person change the code and send the create again with the same product id and key. `PATCH /products/{id}` and `POST /products/from-catalogue` still answer a bare 409 for a taken code, as can a `PATCH` that takes the code at the same moment as a create.

**503 means try again.** A deadlock or serialization failure in the database answers 503 `service_unavailable` (it was 409 before). Nothing of that request was saved, including a whole `POST /sync/events` batch: send it again unchanged.

**Way A, rename and retry.** Only for a create the server **definitely refused** (409 `duplicate_name`). Change the name on the local product and in the queued mutation, then send it again with the **same product id**. A refused request stores nothing, so the same `Idempotency-Key` is still usable, and the held sales then upload against the original id.

**Changing a product that may already exist on the server.** `POST /products` never updates. Sent again with an existing id:

| Sent again with                     | Answer                     | Effect                            |
| ----------------------------------- | -------------------------- | --------------------------------- |
| the same key, same content          | 204                        | none (a safe retry)               |
| the same key, changed content       | 409 `idempotency_conflict` | none                              |
| a **new** key, changed or unchanged | 204                        | **none: the changes are dropped** |

So a 204 does not mean an edit was saved. The rules:

1. Never edit a queued `product.create` that has been sent and whose outcome is unknown (timeout, lost connection, 5xx). Retry it **unchanged** with its original key.
2. Send every later edit as its own change **after** the create: `PATCH /products/{id}` for name, category, code, barcode, reorder level and favourite; `PUT /products/{id}/units` for units. The app's `updateProduct` already queues a separate `product.update`; keep it that way.
3. On 409 `idempotency_conflict` for a create, the original content was applied. Send the difference with `PATCH` or `PUT`; do not resend the create with a new key.

**Way B, use the existing product, only after explicit confirmation.** Show both products side by side (name, units, unit sizes) and state what will move. If the person confirms: re-point each queued event from the local product id and unit ids to the existing product's ids, check every unit maps to one with the **same size** (if not, do not offer this way), recompute `qtyBase`, then drop the queued create. **Do not add the two stock counts together and do not merge stock-in or count history automatically.** A queued count for the local product must be shown to the person and counted again, not transferred. The server has no merge route.

### 2. Bulk entries are handled one by one

`POST /products/bulk` answers 200 even when some are refused:

```json
{
  "created": ["id"],
  "rejected": [
    { "id": "...", "code": "duplicate_name", "message": "...", "existingProductId": "..." }
  ]
}
```

`POST /products/from-catalogue` marks each result `status: "duplicate_name"` with `existingProductId`. Apply section 1 to **each rejected entry only**; accept the created ones. Today one rejection removes the whole batch from the phone. `duplicate_sku` and `duplicate_barcode` entries have no `existingProductId`: let the person change the code.

**Retrying bulk requests.** Neither `POST /products/bulk` nor `POST /products/from-catalogue` reads `Idempotency-Key` or stores a receipt (the app sends one today; it has no effect). Retries are made safe by the **product ids** only:

- After a timeout or lost reply, send the same request again. Products already there are reported as `created` (bulk) or `exists` (catalogue) and are not duplicated.
- To retry refused entries, change the name or code and send them again **with the same ids**, alone or with the others. The key does not matter.
- `created` or `exists` for an id that was already there **does not apply changed content**. Edit such a product with `PATCH` or `PUT`, as in section 1.
- In a catalogue add, only a taken name is reported per item. A code or barcode that is already used refuses the **whole request** with 409 `conflict` and no `details`; nothing is created.

### 3. Discard confirmation

Before "Throw away" (both `discardUnsent` and `discardRejected`):

- If the thing being discarded is a product, **list every queued sale and other event that depends on it**, with quantities and times, and say they will be lost too. Discard them together or not at all.
- `discardRejected` today deletes the outbox entry with no confirmation and no record. Make it confirm and send a device record like `discardUnsent`.

### 4. The device record (`POST /audit/device-records`)

The server now accepts it, with limits the current payload can break:

| Field                                                  | Rule                                          | Change needed                                                                |
| ------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------- |
| `items`                                                | at most 500; body at most 128 KiB (413)       | Split a larger discard into several records, each with its own id and counts |
| `items[].kind`, `counts` keys                          | only the app's event types and mutation kinds | none today; a new kind needs a backend change first                          |
| `items[].id`                                           | UUID                                          | none                                                                         |
| `items[].productId`                                    | UUID, optional, **new**                       | Send it wherever a product is involved                                       |
| `items[].productName`                                  | optional; stored cut to **80** characters     | Send only for a product never synced. Never join several names into one      |
| `products.createMany`                                  |                                               | Send **one item per product** (productId and name)                           |
| `items[].unitId`, `unitName`                           | UUID; at most 50 characters                   | Prefer `unitId`                                                              |
| `qty`, `occurredAt`                                    | a number; ISO date-time                       | none                                                                         |
| `byUserName`, `byRole`, `ofUserName`, `deviceId`, `at` | ignored and not stored                        | may be left out                                                              |

Answers: 204 done (also for an exact retry). 400 or 413: fix the payload, retrying cannot help. 403: not this user's to send. 409 `idempotency_conflict`: this record id was already used for other content. **429: the daily limit (40 per person, 20 per device).** Today the app treats a 429 as a network error and retries it first on every cycle, which would block everything queued behind it: skip the device record, carry on with the queue, and try it again the next day.

Owners and managers can read the items for 90 days at `GET /audit/device-records/{recordId}` (the id is `recordId` in the `device.changes_discarded` entry of `GET /audit`). After that it is 404 and only the summary remains. No screen is required for the pilot.

**If the server refuses the record**, keep it. Today a 400 or 413 leaves the record on the phone as "Not accepted", where "Try again" resends the same payload and "Throw away" deletes the only copy waiting to be sent. Do not offer "Throw away" for a device record; rebuild it (split the items) and send it again. Do not delete the local `deviceAudit` entry until the server has answered 204. The 500-item limit needs a backend with migration 0020; an older one still accepts 200.

### 5. Coordinate token refresh across tabs

Refresh tokens are single use. Reusing one ends the whole session, and there is **no grace window**. Two tabs refreshing together will sign the person out. Wrap refresh in a Web Lock (`navigator.locks.request('afroinv-refresh', ...)`, as `engine.ts` already does for sync); inside the lock, read the stored token again and use it if another tab has just rotated it; tell other tabs with `BroadcastChannel`. A lost reply to a refresh request still ends the session when retried; see `REFRESH_TOKEN_LOST_RESPONSE.md`. After a 429, wait and retry; do not sign out.

### 6. Stock flags: missing titles and expired batches

`GET /sync/pull` and `GET /sync/conflicts` can send six conflict kinds. `ConflictKind` in `lib/api/contract.ts` and `KIND_TITLE` in `app/sync/page.tsx` know three, so the other three show with no title.

| `kind`          | Meaning                                                            | Suggested title and actions                                         |
| --------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| `clock_suspect` | A phone's clock looks wrong                                        | "Check this phone's date and time"; show `message`, offer accept    |
| `unit_mismatch` | An event used a unit size that differs from the server's           | "Unit size does not match"; show `message`, offer accept or a count |
| `expired_stock` | A sale could only be covered by expired stock that nobody approved | "Expired stock was needed"; approve the batch, or record spoilage   |

Always give unknown kinds a fallback title.

**Approving an expired batch** needs `stock.adjust` (owner or admin) and a connection:

1. `GET /stock/{productId}/batches`, and show the batches whose `expiryDate` has passed. The conflict carries the `productId` but no batch id.
2. After the person confirms, `POST /stock/{productId}/batches/{batchId}/approve-expired` with `{ "note": "..." }` (optional, at most 500 characters). 200 returns the approval; repeating it returns the same one. 409 `conflict`: the batch has not expired. 404: none of it is left.
3. Pull again. The server closes the flag once the stock it approved covers the sale.

## Other backend behaviour that changes

| Route                                                     | Change                                                                                                    | App should                                                                                      |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `POST /sync/events`                                       | a sale is rejected (`bad_payload`) if `totalMinor` is not `unitPriceMinor x qty` within half a minor unit | No change needed: `Math.round(unitPriceMinor * qty)` passes. Put discounts in `unitPriceMinor`. |
| `POST /auth/change-password`, `POST /auth/reset-password` | 400 (`newPassword`, `sameAsCurrent`) for reusing a temporary password                                     | Show it on the new-password field.                                                              |
| `POST /auth/change-password`, operator `password/change`  | a wrong current password is 400 (`currentPassword`, `incorrect`), not 401                                 | Show it on the field; do not sign out.                                                          |
| `POST /platform/operator/auth/password/change`            | 400 (`newPassword`, `sameAsCurrent`) for a temporary password, even with spaces added                     | No change needed: the screen shows `details` messages.                                          |
| `POST /auth/accept-invite`, `POST /auth/reset-password`   | codes die when their issuer is deactivated or demoted                                                     | Ask for a new code.                                                                             |
| `POST /staff`                                             | 429 after many attempts                                                                                   | Show "try again later".                                                                         |
| Sign-in and password checks                               | several requests at once can get 429                                                                      | Never send sign-in twice in parallel (disable the button).                                      |

## Purchase orders and long histories (D-081, D-082)

No screen writes purchase orders today, so nothing breaks. When one does:

- Create as `draft` or `sent`; move only `draft` → `sent` → `received`, or cancel a draft or sent order.
- `409 conflict` (`details[0].rule`: `invalid_status_transition`, `order_closed`, `supplier_fixed`) and `400 validation_failed` (`required`, `duplicate_line`, `unknown_product`, `unknown_unit`, `not_received`) are final: do not retry; show the reason and reload the order.
- The sync engine applies a PO locally before the server answers. On a refusal it must restore the server's copy.

`GET /stock/{productId}/movements` accepts `limit` (up to 500) and `before` (the first `eventId` you have) for paging backwards. Without them it returns everything, as before.

## Audit log page (`GET /audit`)

No frontend change is needed: the URL, query (`page`, `pageSize`, `category`), bearer token and response shape match the backend. "Could not load the audit log" on the hosted app is the hosted API being older than `main`; on 2026-12-27 it answered 404 for this route. The API needs redeploying.

## Temporary passwords (D-085)

`POST /auth/change-password` and `POST /auth/reset-password` now answer 400 (`newPassword`, `sameAsCurrent`) if the new password is the temporary one an owner or admin gave that person, at any later time. Show the message; no new field or code.

## Sign in with Google (D-091)

Use Google Identity Services in the browser; send its `credential` (an ID token) as `idToken`.

1. `POST /auth/google` `{ idToken, deviceId?, deviceLabel? }`: 200 is the normal session (same as `POST /auth/login`). 404 `not_found` (details rule `noAccount`) means no account uses that Google email: ask for business name, currency and time zone, then
2. `POST /auth/google/register` `{ idToken, businessName, currency, timezone, deviceId?, deviceLabel? }`: 201, same body as `POST /auth/register`. 409 if the email already has an account.

401 `invalid_credentials`: the token was refused (expired, unverified email, another app's client id); ask the person to try again. 403 `account_deactivated`. 503: Google sign-in is not set up on this server, or Google could not be reached. The ID token lasts about an hour, so keep it in memory only while the business form is open. A person who signs in with Google never gets `mustChangePassword`, even if they had a temporary password.

## Known frontend issues (found in the audit; none fixed by the backend)

- A 429 on refresh during sync is treated as permanent; it should be retried later (see 5).
- Three conflict kinds have no titles, and there is no screen to approve an expired batch (section 6).
- Unknown profit is shown as 0: show a dash when `grossProfitMinor` or `marginPct` is absent, show `margin.coverageBps`, and do not ignore `complete: false` on stock values.
- The alert badge may never clear.
- Reorder level: the app uses `<=`, the server `<`; agree one rule.
- Some notification kinds offered by the app are never sent.
- The waste figure includes count shortfalls and downward adjustments; "Thrown away" understates what it contains.
- No Content-Security-Policy or frame protection on the hosted app (only HSTS).
- Registration codes do not restrict sign-up (open sign-up, D-073); do not present them as required.

## Integration status (checked 2026-12-27)

Method: every request in frontend commit `2877b56` (`src/lib/api/http-client.ts`, `src/lib/operator/client.ts`) compared with this branch, and the real app run in Chrome against a local API and a disposable database. This says nothing about the hosted API.

"Browser" = the request was made by the app in Chrome. "Direct" = sent by a script in the client's shape because no screen sends it.

| Frontend requests                                                                                                                | Screens                                                        | Permission                                                    | Status                                                                 | Checked                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `POST /auth/register`, `login`, `refresh`, `logout`, `accept-invite`, `reset-password`, `change-password`; `GET /me`             | welcome, signup, join, login, first password, sign out         | public or signed in                                           | Matched (two-tab refresh: section 5)                                   | Browser. Voluntary password change has no screen                                                  |
| `GET /staff`, `GET /staff/invites`, `POST /staff`, `PATCH /staff/:id`, `POST /staff/:id/reset-code`, `DELETE /staff/invites/:id` | staff                                                          | `staff.manage_attendants` (managers: `staff.manage_managers`) | Matched                                                                | Browser, except invite revoke                                                                     |
| `POST /staff/invites`                                                                                                            | none (client method only)                                      | same                                                          | Missing frontend integration                                           | Direct                                                                                            |
| `POST /sync/events`, `GET /sync/pull`, `POST /sync/conflicts/:id/resolve`                                                        | all shop screens, sync                                         | signed in; resolve needs `stock.adjust`                       | Contract mismatch: three conflict kinds unknown to the app (section 6) | Browser                                                                                           |
| `POST /products`, `POST /products/bulk`, `PATCH`, `DELETE /products/:id`, `PUT /products/:id/units`, `GET /catalogue/templates`  | products, units, catalogue picker                              | `catalogue.write`; delete: `record.archive`                   | Matched (refused products: sections 1 and 2)                           | Browser, including photo add and remove                                                           |
| `POST /stock/counts`, `GET /stock/counts`, `confirm`, `return`                                                                   | count                                                          | `count.request_review`; confirm and return: `count.submit`    | Matched                                                                | Browser                                                                                           |
| `GET /stock/counts/:id`                                                                                                          | none                                                           | signed in                                                     | Missing frontend integration                                           | Direct                                                                                            |
| `PUT /suppliers/:id`, `PUT /purchase-orders/:id`, `GET /suppliers/cost-history`                                                  | none (client methods only; delivery lists suppliers from pull) | `catalogue.write`; history needs `cost.view`                  | Missing frontend integration                                           | Direct                                                                                            |
| `GET /reports/summary`, `GET /reports/export.csv`                                                                                | home, reports                                                  | `report.view`, `data.export`                                  | Contract mismatch: unknown profit shows as 0                           | Browser                                                                                           |
| `GET /alerts`                                                                                                                    | alerts                                                         | signed in                                                     | Matched                                                                | Browser (empty list)                                                                              |
| `POST /push/subscriptions`, `DELETE /push/subscriptions/:id`                                                                     | alerts settings                                                | signed in                                                     | Request shape matched; not usable (no provider, no key)                | Not run. The app drops the chosen alert `kinds`                                                   |
| `POST /audit/device-records`                                                                                                     | shared-phone discard                                           | signed in                                                     | Matched within limits (section 4)                                      | Browser                                                                                           |
| `GET /audit`                                                                                                                     | audit                                                          | `report.view` (owner and manager)                             | Matched                                                                | Browser, all filters                                                                              |
| `GET /activity`                                                                                                                  | activity, More menu                                            | none                                                          | **Missing backend endpoint** (deferred by the owner)                   | Browser: 404                                                                                      |
| `/platform/operator/**`                                                                                                          | operator                                                       | operator session                                              | Matched                                                                | Browser: first sign-in, MFA, invitations, revoke, sign-out. Recovery codes and revoke-all not run |

### Found while testing

- **Operator invitation codes cannot be entered in the app.** The operator screen says to give the code to the owner for the "New business" screen, which has no code field. `POST /auth/register` accepts `registrationCode` (checked directly). Sign-up is open, so nobody is blocked, but the invitation is never marked used. Add an optional field, or remove the instruction.
- **Unknown profit shows as `₦0` and `0% of sales`** (reproduced with a sale larger than recorded stock).
- **Two open tabs sign the person out** (reproduced: `reuse_detected`, both tabs). Section 5.
- The operator session is held in memory only: a reload returns to sign-in.
- `PENDING_ENDPOINTS` in `http-client.ts` is out of date: apart from `GET /activity`, the listed routes exist.
- The app treats an access token as expired 30 seconds early, so never configure the API's access-token life near that (default 900 s).

## Backend routes the app does not use

Unless stated, a route needs a bearer token and is limited to the caller's business. Full schemas: `openapi/openapi.json` (many bodies are only typed there as objects).

| Route                                                                      | Purpose                                | Permission                                          | Request → response                                                                                                         | Possible screen; notes                                                                |
| -------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `GET /audit/device-records/:recordId`                                      | Items of one discard                   | `report.view`                                       | → record with items                                                                                                        | Audit entry detail; 404 after 90 days                                                 |
| `GET /catalogue`                                                           | Starter catalogue, marking what exists | signed in                                           | `q?`, `category?` → entries with `alreadyAdded`                                                                            | Catalogue picker                                                                      |
| `POST /products/from-catalogue`                                            | Add many from the catalogue            | `catalogue.write`                                   | `{items:[{templateKey,id,name?,category?,sku?,barcode?,reorderLevelBase?,isFavourite?,prices?}]}` (≤100) → result per item | Catalogue picker; section 2                                                           |
| `GET /products`, `GET /products/:id`, `GET /products/:id/units`            | Read products                          | signed in                                           | `q?`, `categoryId?`, `archived?`, `limit?`, `cursor?` → page                                                               | The app reads from pull                                                               |
| `GET /products/:id/convert`                                                | Unit conversion                        | signed in                                           | `qty`, `from`, `to` → converted quantity                                                                                   | none needed                                                                           |
| `GET`, `PUT`, `DELETE /products/:id/photo`                                 | Photo as a stored file                 | change: `catalogue.write`                           | image body / file                                                                                                          | The app uses `photoUrl` data URLs. File storage is off by default in production (503) |
| `POST /products/:id/restore`                                               | Undo a delete                          | `record.archive`                                    | → 204; 409 `duplicate_name`                                                                                                | Deleted products                                                                      |
| `GET`, `POST /categories`, `PATCH`, `DELETE /categories/:id`               | Manage categories                      | change: `catalogue.write`; delete: `record.archive` | `{id?,name}` → `{id,name,productCount}`                                                                                    | Category settings; delete only if unused                                              |
| `GET /stock`                                                               | Stock of every product                 | signed in                                           | → stock levels (cost only with `cost.view`)                                                                                | The app reads from pull                                                               |
| `GET /stock/:productId/movements`                                          | Stock history                          | signed in                                           | `limit?`, `before?` → movements                                                                                            | Product history                                                                       |
| `GET /stock/:productId/batches`                                            | Batches, first expiry first            | signed in                                           | → batches                                                                                                                  | Product detail                                                                        |
| `POST /stock/:productId/batches/:batchId/approve-expired`                  | Allow selling an expired batch         | `stock.adjust`                                      | `{note?}` → approval                                                                                                       | Needed for `expired_stock` flags                                                      |
| `GET /stock/counts/:sessionId/variance`                                    | Count differences                      | `count.submit`                                      | → lines                                                                                                                    | Count review                                                                          |
| `GET /sync/conflicts`                                                      | Flags                                  | signed in                                           | `status?` → conflicts                                                                                                      | The app reads from pull                                                               |
| `PATCH /alerts/:id`                                                        | Mark read or dismissed (caller only)   | signed in                                           | `{status}` → alert                                                                                                         | Alerts; fixes the badge                                                               |
| `GET /reports/sales`, `margin`, `movers`, `waste`, `stock-value`, `weekly` | Detailed reports                       | `report.view`                                       | period query → report                                                                                                      | Reports; show coverage fields                                                         |
| `GET /health`, `GET /ready`                                                | Operations                             | public                                              | → status                                                                                                                   | none                                                                                  |
