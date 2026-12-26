# Retention of discarded-change details (pilot policy, 2026-12-26)

This policy covers one kind of data: the item list of changes that were thrown away on a phone before reaching the server (`POST /audit/device-records`, D-079). **It is separate from D-013** (retention, deletion and append-only events), which is still open. Nothing here decides how long sales, stock events, people or the audit log are kept.

## What is kept, and for how long

| Where                                    | Contents                                                                                                                                                                                                         | Kept                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `audit_log` (`device.changes_discarded`) | business, actor, affected user, server time, record id, server device id, total, number of items, count per change type                                                                                          | As long as the audit log itself (not decided; D-013). Never changed. |
| `device_discard_record`                  | the same identifiers and counts, and per item: change type, item id (UUID), product id if known, quantity, unit id (or unit name if no unit matches), time of the change; a product name only as described below | **90 days** from receipt, then deleted                               |

**Product names.** No name is stored for a product the server knows: an id is kept, and a name the phone sent that matches a product of the business is replaced by that product's id (`matchedByName`). A name (at most 80 characters) is stored only for a product the server has never received, because nothing else identifies it. It is text a person typed, so it can contain anything they typed; it leaves with the record after 90 days.

**Never stored:** people's names, roles, the phone's own device id or clock, costs, prices, or any other field the phone sends.

## Who can see it

Owners and managers of the same business, through `GET /audit/device-records/{recordId}`. Each successful read is audited (`device.discard_details_viewed`), as is each refusal of an attendant (`device.discard_details_denied`). Row-level security separates businesses. Database administrators can read the table directly, as they can every table.

## How deletion happens

- The API process and the alerts worker each run the cleanup at start and then hourly. No person has to do anything.
- An expired record cannot be read, even before the cleanup removes it.
- The database refuses to change a record, and refuses to delete one that has not expired (trigger, by the database clock).
- The audit summary is a separate row in a different table and is not affected.
- A pass that cannot run is logged as the error `device_retention_job_failed` with the database error code; one that failed for some businesses as the error `device_retention_job_incomplete`, with `device_retention_business_failed` for each; a normal one as `device_retention_job_done` with the number deleted. Nothing alerts on these yet.

## Limits of this policy

- Database backups hold deleted records until the backup itself expires (backup retention is open, D-018).
- Deleting a record early, for example on request, needs the database owner to disable the trigger; there is no route for it.
- The limits on how many records are accepted are 40 per person and 20 per signed-in device in 24 hours (`DEVICE_RECORDS_PER_USER_DAILY`, `DEVICE_RECORDS_PER_DEVICE_DAILY`). A request holds at most 200 items and 128 KiB, so one person can add at most 8,000 items a day.
