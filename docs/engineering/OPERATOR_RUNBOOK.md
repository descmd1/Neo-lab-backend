# Operator runbook (pilot)

Audience: the one or two people who hold the **database-owner credential** (`MIGRATION_DATABASE_URL`). During the pilot, two things are done by an operator and never by the application: **letting a new business register**, and **recovering a business Owner's password**.

Status: the commands are implemented and tested (see TEST_STRATEGY). The verification checklist in section 3 is **my suggestion and has not been approved by you**; adopt, change or replace it.

## 1. What the commands are

All commands are `node dist/scripts/operator.js ...` (or `pnpm operator ...` from a checkout; it loads `.env`). They connect with `MIGRATION_DATABASE_URL` when set, otherwise `DATABASE_URL`, so run them where that variable is available, from the deployed build. The runtime application role cannot run them: it has no privilege to create registration codes and none at all on the operator audit.

Only the one-time code is written to **stdout**; everything else goes to **stderr**. To capture just the code: `... > code.txt 2> /dev/null`, then delete the file after sending it. Do not paste a code into a ticket, a group chat or a shared document.

Every command runs in one database transaction together with its audit row, requires a written `--reason`, and records who ran it (`<os-user>@<host>`). Audit rows go to `operator_audit` (append-only; the application cannot read or write it) and, for owner resets, also to the business's own `audit_log`.

| Command                                                                                           | Purpose                                                                                                                            |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `operator registration-invite create --note <label> --reason <why> [--email <addr>] [--days <n>]` | Issue a registration code. `--email` binds it to one address. Default life 14 days (`AUTH_REGISTRATION_INVITE_TTL_DAYS`, 1 to 90). |
| `operator registration-invite list`                                                               | Show codes with status (open, used, revoked, expired), label, issuer, expiry. Never shows a code or hash.                          |
| `operator registration-invite revoke --id <uuid> --reason <why>`                                  | Cancel a code that is unused and unrevoked.                                                                                        |
| `operator owner-reset --email <addr> --reason <why> --verified-by <how>`                          | Issue a one-time recovery code for a business Owner.                                                                               |

## 2. Letting a new business register

1. Decide who the business is. Record the business or ticket in `--note`.
2. Prefer binding the code to the owner's email: `--email owner@example.com`. Then only that address can use it.
3. Run `create`. Send the code to the owner over a private channel, with the sign-up address of the app.
4. The owner registers with the code (one use). The business and its single Owner account are created together.
5. If a code is sent to the wrong person or leaks, `revoke` it at once (`list` to find the id). A used code cannot be revoked; the business it created exists.

## 3. Recovering an Owner's password

Why this is sensitive: the Owner can add and remove Managers and sees everything in the business. Whoever gets a recovery code can become that Owner. The command cannot check who is asking; **you** are the control.

Suggested checklist (not approved; adjust it):

1. The request arrives from a channel you can tie to the Owner (the contact recorded at onboarding), not only from the email on the account.
2. Confirm identity by two independent facts, for example a live call to the phone number recorded at onboarding, plus a detail only the Owner would know (business name, date of registration, an item in their catalogue).
3. Where possible, have a second person agree before you run the command.
4. Run it, putting how you verified in `--verified-by` (for example `"call to number recorded at onboarding, plus catalogue detail"`) and the ticket in `--reason`.
5. Send the code over a **different channel** from the one the request came in on. The code is valid 24 hours and works once.
6. The Owner opens the app's reset screen (`POST /auth/reset-password`), enters the code and **chooses their own new password**. You never see or set the password.
7. Tell the Owner that all their devices will be signed out, and to check Settings for anything unfamiliar. (There is no automatic notification to the Owner: no email provider exists yet.)

What the command does and does not do:

- Works only for an **Owner** with an active account. Managers and Attendants are reset by their Owner or Manager through the app. Refusals are recorded too (`operator.owner_reset_refused`).
- Cancels any earlier unused recovery code for that Owner, so only one is ever live.
- Does not sign anyone out when issued; completing the reset signs out every device.

## 4. What is recorded, and how to look

```sql
-- as the database-owner role
SELECT created_at, operator, action, reason, business_id, metadata
  FROM operator_audit ORDER BY created_at DESC LIMIT 50;
```

Rows never contain a code, password or hash. They cannot be edited or deleted by the application or by the owner role in normal use (triggers raise `AF001`).

## 5. Security implications (read before relying on this)

- **The operator is the trust anchor.** The commands add an audited, repeatable path; they do not limit what a person with the database-owner credential can do. That person can still write SQL directly, and a superuser can disable the audit triggers. The append-only audit is evidence, not a lock. Keep the credential with as few people as possible. Shipping audit rows to an external store and holding the credential in a secrets manager belong to hosting (D-018, open).
- **Social engineering is the main risk of owner recovery.** A convincing impersonator plus a careless operator is an account takeover of an entire business. The checklist reduces this; it does not remove it.
- **Codes are bearer secrets.** Anyone who sees a registration or recovery code before it is used can use it. Hence the private channel, short life, single use and (for registration) email binding.
- **No owner notification.** Without an email provider the system cannot tell the Owner that a recovery code was issued. The event is in the business's audit log but nothing reads that yet.
- **Where the code lives:** it is printed once and never stored; the database keeps only a SHA-256. If it is lost, issue another (which cancels the first).
- **Single instance.** The application's rate limiting is in memory, so one API instance only (see D-030). The operator commands are unaffected.
