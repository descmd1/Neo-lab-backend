# Permissions matrix

Source of truth in code: `src/modules/auth/rbac/permissions.ts`. A unit test (`permissions-doc.test.ts`) parses the table below and fails if it differs from the code, so this page cannot drift.

## Tenant model

- The platform hosts many independent businesses. Business data is isolated in PostgreSQL (row-level security with a composite tenant key on every table) and again in the backend (every request runs inside one business's transaction).
- Each business has **exactly one Owner**, created automatically when the business registers (a database constraint enforces one owner per business). Registration is **invite-only during the pilot** (D-039, as directed): an operator issues a registration code first.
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

- Catalogue routes (Prompt 4): reads (`GET /products`, `/products/:id`, `/units`, `/convert`, `/photo`, `/catalogue`, `/categories`) need only a signed-in user, so attendants can sell; `catalogue.write` covers bulk add, photo upload and removal, category create and rename; `record.archive` covers restoring a product and deleting a category. Every route x role is in `rbac.test.ts`.
- Only the staff routes were first enforced end to end. The other permissions are defined and unit-tested, and will be enforced and tested end to end when their routes are built.
- Attendants never receive cost, margin or value fields: a response interceptor removes them for any role without `cost.view`, as a safety net on top of the handlers.
- Registration, invitations and recovery are not role permissions: registration needs an operator-issued code, staff invites follow the staff rules above, and an Owner's password is recovered only through the operator command (see `OPERATOR_RUNBOOK.md`).

## Operators are not an application role

The roles above are inside a business. **Operators** run the platform and are separate: they act through the operator commands (`OPERATOR_RUNBOOK.md`), never through the API, and hold no role in any business. The application's runtime database role has **no privilege** on `operator_account`, `operator_request` or `operator_audit`, and only column-level read and mark-used rights on `registration_invite`. An Owner's password can be recovered only with the signed approval of two different operators; no application permission, including the Owner's, can do or prevent it.
