# Frontend handover: work owned by the frontend (2026-12-26)

For the developer of the PWA. Based on frontend commit `2877b56` and backend branch `feature/final-backend-completion` (not yet merged or deployed). Operator dashboard contract: `PLATFORM_OPERATOR_FRONTEND_API_HANDOVER.md`.

## Before the pilot: hide what the backend does not have

| Item               | What to do                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Activity screen    | `GET /activity` is not built (deferred). Hide the screen and its menu entry.                                                                                                    |
| Push notifications | No notification provider exists (deferred). Do not offer "turn on notifications" or say push alerts will arrive. In-app alerts (`GET /alerts`) work when the worker is running. |

## Required changes, in order of importance

File names refer to frontend commit `2877b56`.

### 1. A refused new product must not disappear

What happens today: a 409 on `product.create` or `products.createMany` makes `lib/sync/engine.ts` delete the product from the phone. Sales already queued for it are then refused ("Product does not exist on the server"). The outbox keeps both, but there is no way to rename, and "Try again" fails while the name is taken.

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

| Field                                                  | Rule                                          | Change needed                                                                      |
| ------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `items`                                                | at most 200; body at most 128 KiB (413)       | Split a larger discard into several records, each with its own id and counts       |
| `items[].kind`, `counts` keys                          | only the app's event types and mutation kinds | none today; a new kind needs a backend change first                                |
| `items[].id`                                           | UUID                                          | none                                                                               |
| `items[].productId`                                    | UUID, optional, **new**                       | Send it wherever a product is involved                                             |
| `items[].productName`                                  | optional, at most **80** characters, else 400 | Send only for a product never synced, cut to 80. Never join several names into one |
| `products.createMany`                                  |                                               | Send **one item per product** (productId and name)                                 |
| `items[].unitId`, `unitName`                           | UUID; at most 50 characters                   | Prefer `unitId`                                                                    |
| `qty`, `occurredAt`                                    | a number; ISO date-time                       | none                                                                               |
| `byUserName`, `byRole`, `ofUserName`, `deviceId`, `at` | ignored and not stored                        | may be left out                                                                    |

Answers: 204 done (also for an exact retry). 400 or 413: fix the payload, retrying cannot help. 403: not this user's to send. 409 `idempotency_conflict`: this record id was already used for other content. **429: the daily limit (40 per person, 20 per device).** Today the app treats a 429 as a network error and retries it first on every cycle, which would block everything queued behind it: skip the device record, carry on with the queue, and try it again the next day.

Owners and managers can read the items for 90 days at `GET /audit/device-records/{recordId}` (the id is `recordId` in the `device.changes_discarded` entry of `GET /audit`). After that it is 404 and only the summary remains. No screen is required for the pilot.

### 5. Coordinate token refresh across tabs

Refresh tokens are single use. Reusing one ends the whole session, and there is **no grace window**. Two tabs refreshing together will sign the person out. Wrap refresh in a Web Lock (`navigator.locks.request('afroinv-refresh', ...)`, as `engine.ts` already does for sync); inside the lock, read the stored token again and use it if another tab has just rotated it; tell other tabs with `BroadcastChannel`. A lost reply to a refresh request still ends the session when retried; see `REFRESH_TOKEN_LOST_RESPONSE.md`. After a 429, wait and retry; do not sign out.

## Other backend behaviour that changes

| Route                                                     | Change                                                                                                    | App should                                                                                      |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `POST /sync/events`                                       | a sale is rejected (`bad_payload`) if `totalMinor` is not `unitPriceMinor x qty` within half a minor unit | No change needed: `Math.round(unitPriceMinor * qty)` passes. Put discounts in `unitPriceMinor`. |
| `POST /auth/change-password`, `POST /auth/reset-password` | 400 (`newPassword`, `sameAsCurrent`) for reusing a temporary password                                     | Show it on the new-password field.                                                              |
| `POST /auth/accept-invite`, `POST /auth/reset-password`   | codes die when their issuer is deactivated or demoted                                                     | Ask for a new code.                                                                             |
| `POST /staff`                                             | 429 after many attempts                                                                                   | Show "try again later".                                                                         |
| Sign-in and password checks                               | several requests at once can get 429                                                                      | Never send sign-in twice in parallel (disable the button).                                      |

## Known frontend issues (found in the audit; none fixed by the backend)

- A 429 on refresh during sync is treated as permanent; it should be retried later (see 5).
- Conflict types `clock_suspect`, `unit_mismatch`, `expired_stock` have no titles, and there is no screen to approve an expired batch.
- Unknown profit is shown as 0: show a dash when `grossProfitMinor` or `marginPct` is absent, show `margin.coverageBps`, and do not ignore `complete: false` on stock values.
- The alert badge may never clear.
- Reorder level: the app uses `<=`, the server `<`; agree one rule.
- Some notification kinds offered by the app are never sent.
- The waste figure includes count shortfalls and downward adjustments; "Thrown away" understates what it contains.
- No Content-Security-Policy or frame protection on the hosted app (only HSTS).
- Registration codes do not restrict sign-up (open sign-up, D-073); do not present them as required.
