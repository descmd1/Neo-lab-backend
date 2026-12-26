# Permissions matrix

Source of truth in code: `src/modules/auth/rbac/permissions.ts`. A unit test (`permissions-doc.test.ts`) parses the table below and fails if it differs from the code, so this page cannot drift.

## Tenant model

- The platform hosts many independent businesses. Business data is isolated in PostgreSQL (row-level security with a composite tenant key on every table) and again in the backend (every request runs inside one business's transaction).
- Each business has **exactly one Owner**, created automatically when the business registers (a database constraint enforces one owner per business). Sign-up is **open** (D-073): a registration code is optional.
- A business has any number of Managers and Attendants.
- Owner and Manager have the same operational permissions. The **only** Owner-only capability is adding, removing, promoting, demoting or resetting **Managers** (`staff.manage_managers`).
- A Manager cannot make themselves or anyone else a Manager, cannot change anyone's role, cannot touch the Owner, and cannot change ownership. Nobody can change their own role. The Owner role cannot be assigned, removed or transferred through the API; ownership transfer is not decided and not built.

## Matrix as implemented

`yes` means allowed. Rows marked **pilot** are the Attendant restrictions you chose to retain for now (decision 6); they are my earlier proposal, not stated in the Task Plan, and remain open to change later (D-012 note 1).

| Permission                | Owner | Manager | Attendant | Meaning                                                                                                                        |
| ------------------------- | ----- | ------- | --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `sale.record`             | yes   | yes     | yes       | Record a sale                                                                                                                  |
| `stock.in`                | yes   | yes     | no        | Receive a delivery (stock-in). **Pilot restriction**                                                                           |
| `stock.spoilage`          | yes   | yes     | yes       | Record spoilage or damage (reason required, value hidden)                                                                      |
| `stock.adjust`            | yes   | yes     | no        | Adjust stock. **Pilot restriction**                                                                                            |
| `count.enter`             | yes   | yes     | yes       | Enter counted quantities in a stock count                                                                                      |
| `count.request_review`    | yes   | yes     | yes       | Send your own finished count for an Owner or Manager to confirm (D-067)                                                        |
| `count.submit`            | yes   | yes     | no        | Submit a count and post its adjustments: confirm or return a count sent for review, read count variance. **Pilot restriction** |
| `cost.view`               | yes   | yes     | no        | See cost, margin, stock value, count variance value                                                                            |
| `catalogue.write`         | yes   | yes     | no        | Create and edit products, units, suppliers                                                                                     |
| `record.archive`          | yes   | yes     | no        | Archive or delete records                                                                                                      |
| `report.view`             | yes   | yes     | no        | Reports                                                                                                                        |
| `data.export`             | yes   | yes     | no        | CSV and data export                                                                                                            |
| `staff.manage_attendants` | yes   | yes     | no        | Invite, edit, deactivate and reset Attendants                                                                                  |
| `staff.manage_managers`   | yes   | no      | no        | Invite, edit, promote, demote, deactivate, reset Managers                                                                      |
| `business.settings`       | yes   | yes     | no        | Business name and time zone                                                                                                    |

Notes:

- Catalogue routes (Prompt 4): reads (`GET /products`, `/products/:id`, `/units`, `/convert`, `/photo`, `/catalogue`, `/categories`) need only a signed-in user, so attendants can sell; `catalogue.write` covers creating products one at a time or in bulk (`POST /products`, `POST /products/bulk`), adding from the starter catalogue, photo upload and removal, category create and rename; `record.archive` covers restoring a product and deleting a category. Every route x role is in `rbac.test.ts`.
- Every route declares its access rule, and `test/integration/rbac.test.ts` checks each route against each role; the test fails if a route is added without a row. The staff routes were the first to be enforced end to end (Prompt 3); the other routes were added and tested as they were built.
- Audit routes (D-074, D-078, D-079): `GET /audit` needs `report.view` (Owner, Manager). `POST /audit/device-records` is open to every signed-in user, but only as themselves and for their own business; recording **another person's** thrown-away changes needs Owner or Manager (checked in the handler). `GET /audit/device-records/{recordId}` (the discarded items, 90 days) needs `report.view`, and both reads and refusals are audited (D-079). No route edits or deletes audit entries.
- Codes and authority (D-078): a staff invite or reset code stops working when its issuer is deactivated or loses the right to issue it; demoting or deactivating a Manager revokes the codes they left open.
- Stock routes (Prompt 6 corrections, 2026-12-07): `GET /stock/counts/:sessionId/variance` needs `count.submit` (Owner, Manager; Attendant 403). `GET /stock/:productId/movements` is open to every signed-in user but the response depends on the role: Owner and Manager get the full history (cost fields only with `cost.view`); an Attendant gets a restricted operational history (sales, voids, deliveries, spoilage; no cost, value, margin, counts, adjustments, variance, supplier, user or device ids). `POST /stock/:productId/batches/:batchId/approve-expired` needs `stock.adjust` (Owner, Manager; Attendant 403) and is audited (D-063). It is also the only way a backdated sale (D-064) can take a batch that was expired when the server received it.
- Alerts and push (Prompt 7, 2026-12-10): `GET /alerts`, `PATCH /alerts/:id`, `POST /push/subscriptions` and `DELETE /push/subscriptions/:id` are open to every signed-in role (the existing `GET /alerts` rule is unchanged) and add **no new permission**. Alert read/dismissed state is **per user**, so a change by an Attendant never affects what an Owner or Manager sees. A user can revoke only their own push subscription. No alert or push message carries cost, margin or value. _Assumption to confirm:_ per-user state was chosen because the permission policy (D-012) does not say who may dismiss a shared alert; making dismissal business-wide would need a decision.
- Attendants never receive cost, margin or value fields: a response interceptor removes them for any role without `cost.view`, as a safety net on top of the handlers.
- Registration, invitations and recovery are not role permissions: registration is open (D-073), staff invites follow the staff rules above, and an Owner's password is recovered only through the operator command (see `OPERATOR_RUNBOOK.md`).

## Operators are not an application role

The roles above are inside a business. **Operators** run the platform and are separate: they act through the operator commands (`OPERATOR_RUNBOOK.md`), never through the API, and hold no role in any business. The application's runtime database role has **no privilege** on `operator_account`, `operator_request` or `operator_audit`, and only column-level read and mark-used rights on `registration_invite`. An Owner's password can be recovered only with the signed approval of two different operators; no application permission, including the Owner's, can do or prevent it.
