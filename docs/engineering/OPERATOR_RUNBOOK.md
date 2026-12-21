# Operator runbook (pilot)

Audience: the people who run the platform. During the pilot, three things are done by an operator and never by the application: **letting a new business register**, **recovering a business Owner's password**, and **adding or removing operators**.

Status: implemented and tested (see TEST_STRATEGY). The rules below are **approved** (DECISION_LOG D-042, D-043, D-045). The one limit the software cannot remove is in section 7.

## 1. Who is an operator

An operator is **a person with their own signing key**, registered in the database. The shared database-owner credential (`MIGRATION_DATABASE_URL`) only gives a connection. It does **not** identify anyone: a command is attributed to a person only if it carries a signature made with that person's private key, and the database stores only public keys.

- **Key.** Each person creates their own Ed25519 key pair on **their own machine** with `operator keygen --out <file>`. The private key is stored in that file, encrypted with a passphrase (at least 14 characters; scrypt + AES-256-GCM). The passphrase is typed on the terminal, hidden. It is never accepted as an argument, an environment variable, a file or a pipe, so it cannot end up in shell history or a process list.
- **Never share** the key file or the passphrase, and never use someone else's. If a key may be exposed, disable that operator at once (section 6).
- **Fingerprint.** `keygen` prints the key's fingerprint (64 hex characters in groups of four). It is how people confirm a key is the right one, by reading it out loud on a call (section 6).
- **At least two active operators are needed** before any Owner can be recovered. With fewer, recovery waits (section 4).

## 2. Commands

All commands: `node dist/scripts/operator.js ...` (or `pnpm operator ...` from a checkout; it loads `.env`). They connect with `MIGRATION_DATABASE_URL` when set, otherwise `DATABASE_URL`. The application's runtime role has no privilege on any operator table.

Every command except `keygen`, `account bootstrap`, `account list` and `audit-verify` needs `--key <file>` (or `OPERATOR_KEY_FILE`) and asks for your passphrase. Only the one-time code is written to **stdout**; everything else goes to **stderr**. To capture just the code: `... > code.txt 2> /dev/null`, then delete the file after passing the code on. Do not paste a code into a ticket, a group chat or a shared document.

Every command runs in one database transaction together with its audit rows, needs a written reason, and stores a **signed** audit record in `operator_audit` (section 5).

| Command                                                                                              | Purpose                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `operator keygen --out <file>`                                                                       | Create your own key pair on your machine. Prints the public key (stdout) and fingerprint (stderr).                                                     |
| `operator account bootstrap --handle H --name N --public-key K --fingerprint F --reason R`           | Install time only: register the **first two** operators. Closed once two accounts exist.                                                               |
| `operator account list`                                                                              | Operators, status, fingerprints.                                                                                                                       |
| `operator account request-add --key f --handle H --name N --public-key K --fingerprint F --reason R` | An operator proposes a new operator. Needs approval by a different operator.                                                                           |
| `operator account approve-add --key f --request-id ID --fingerprint F --note N`                      | A different operator approves. You must type the fingerprint the new person read out.                                                                  |
| `operator account disable --key f --handle H --reason R`                                             | Disable an operator (lost or exposed key). One operator may do this; it cannot be undone.                                                              |
| `operator registration-invite create --key f --note N --reason R --email E [--days D]`               | Issue a registration code **bound to one email address** (`--email` is required). Default life 14 days (`AUTH_REGISTRATION_INVITE_TTL_DAYS`, 1 to 90). |
| `operator registration-invite list` / `revoke --id ID --reason R`                                    | Show codes (never a code or hash) / cancel an unused one. Both need `--key`.                                                                           |
| `operator owner-reset request --key f --email E --channel C --reason R`                              | Step 1 of 2: record who asks, for which Owner, and how identity was verified. **Issues nothing.**                                                      |
| `operator owner-reset approve --key f --request-id ID --note N`                                      | Step 2 of 2, by a **different** operator: issues the one-time code.                                                                                    |
| `operator owner-reset reject --key f --request-id ID --note N` / `cancel ...`                        | Reject (a different operator) or withdraw (the requester) a pending request.                                                                           |
| `operator requests --key f`                                                                          | Pending and recent requests, with who made and who decided each.                                                                                       |
| `operator audit-verify`                                                                              | Re-check every signature in the record. Needs no key.                                                                                                  |

## 3. Letting a new business register

1. Decide who the business is. Record the business or ticket in `--note`.
2. Run `registration-invite create ... --email owner@example.com`. The email is **mandatory**: only that address can use the code (the application, the command and the database all refuse an unbound code).
3. Send the code to the owner over a private channel, with the sign-up address of the app.
4. The owner registers with the code (one use) and the same email. The business and its single Owner account are created together.
5. If a code is sent to the wrong person or leaks, `revoke` it at once. A used code cannot be revoked; the business it created exists.

## 4. Recovering an Owner's password (two operators, always)

Why this is sensitive: the Owner can add and remove Managers and sees everything in the business. Whoever gets a recovery code can become that Owner. The software cannot check who is asking; the two operators are the control, and the software makes sure there really are two of them.

**The rule (approved):** two genuinely different, independently authenticated operators. One requests, a different one approves. If a second operator is not available, **the recovery waits. Nothing bypasses the second approval, even in the pilot.** There is no override, no break-glass option and no way for the requester to approve their own request. The database itself refuses both.

Procedure:

1. **Verify the Owner's identity first**, through an existing, **independently verified business contact channel** (not only the email on the account, and not a channel the requester merely supplied in the same message). Use at least two independent facts, for example a call to a number you already hold from verified onboarding records, plus something only the Owner would know (the date they registered, an item in their catalogue). No new Owner phone field exists; use what you independently hold.
2. **Operator A** runs `owner-reset request`, naming the channel in `--channel` (for example `"call to the landline on the verified business registration, plus catalogue detail"`) and the ticket in `--reason`. This records A's identity and the request. No code exists yet.
3. **Operator B**, a different person on their own machine with their own key, checks A's work (reads the channel and reason with `requests`; speaks to A or to the Owner as needed) and runs `owner-reset approve`. This step is **mandatory** and is not optional "where possible". B's signature is what issues the code.
4. Send the code to the Owner over a **different channel** from the one the request came in on. It is valid 24 hours and works once. Do not write it down anywhere else.
5. The Owner opens the app's reset screen (`POST /auth/reset-password`), enters the code and **chooses their own new password**. No operator sees or sets the password.
6. Tell the Owner that all their devices will be signed out and to check Settings for anything unfamiliar. (There is no automatic notification to the Owner: no email provider exists yet.)

What the commands do:

- Work only for an **Owner** with an active account. Managers and Attendants are reset by their Owner or Manager through the app. Refusals are recorded too.
- A request stays open for 24 hours and then cannot be approved. Only one request per Owner can be pending.
- Approval re-checks everything: B is a different active operator, A is **still** an active operator and signed exactly this request, and the Owner is still an active Owner.
- Approval cancels any earlier unused code for that Owner, so only one is ever live.

**Only one operator available?** Do not run anything. Leave the request pending (it expires) or `cancel` it, tell the Owner that recovery needs a second authorised person and when one will be available. Never share a key or a passphrase to "make two".

## 5. What is recorded, and how to check

Every command writes a row to `operator_audit` (append-only; the application cannot read or write it). For recoveries the rows record:

- **both authenticated operators**: `operator_id` (who acted) and `co_operator_id` (the other person), as registered accounts, not typed names;
- the **verification channel**, the **affected business** and Owner, the request id and the **outcome** (`pending`, `code_issued`, `refused`, `rejected`, `cancelled`);
- a **signed copy** of what was done (`signed_payload`, `signature`), plus `origin` (the machine, informational only).

The business's own `audit_log` also gets an `operator.owner_reset_code_issued` row naming both operators and the channel. **No row ever contains a code, password or hash.** Whether the Owner then actually reset the password shows in the business's audit log (`password.reset`) and in `password_reset.used_at`.

```sql
-- as the database-owner role
SELECT a.created_at, a.action, a.outcome, o.handle AS operator, c.handle AS with_operator,
       a.verification_channel, a.business_id, a.reason
  FROM operator_audit a
  LEFT JOIN operator_account o ON o.id = a.operator_id
  LEFT JOIN operator_account c ON c.id = a.co_operator_id
 ORDER BY a.created_at DESC LIMIT 50;
```

`operator audit-verify` re-checks every signature against the operators' registered public keys and that the columns still say what was signed. Run it periodically, and after any incident. A problem is printed and the exit code is 2.

## 6. Adding, checking and removing operators

- **Install:** each of the first two people runs `keygen` on their own machine, then they register: `account bootstrap` once per person (anyone with the database credential may run it, and only while fewer than two accounts exist). **Each person must read their own fingerprint from their own machine and confirm that the registered fingerprint (`account list`) is the same.** This is the root of trust: if someone registers a key they control and calls it another person's, nothing later can detect it, so do it together.
- **Adding a third or later operator** needs two existing operators: A runs `account request-add` with the new person's public key and fingerprint; the new person reads their fingerprint out loud on a call; B, a different operator, runs `account approve-add` and **types the fingerprint they heard**. A mismatch is refused and recorded.
- **Removing:** `account disable` (one operator suffices, because it only reduces who can act). A disabled operator cannot be re-enabled; a new key goes through the two-operator route. If so many operators are disabled that fewer than two remain, recoveries wait; see section 7 for repair.
- Lost passphrase or key file: nobody can recover it. Disable that operator and register a new key.

## 7. Security implications (read before relying on this)

- **What the software enforces.** Without a valid signature from a registered, active operator's private key, none of these actions can be recorded as done by that operator. A request cannot be approved by the person who made it (command and database). An operator-issued reset code cannot exist without an approved request by two different active operators (database trigger). A request cannot be edited after it is signed. The audit cannot be edited or deleted in normal use (trigger), and edits made by bypassing the trigger are **detected** by `audit-verify`.
- **What it cannot enforce.**
  - **The database credential is still powerful.** Someone with `MIGRATION_DATABASE_URL` can write SQL directly: disable triggers, insert an operator account of their own, or insert rows. Directly inserted rows carry no valid signature and `audit-verify` flags edited or unsigned rows, but nothing in the database can stop the act itself. Keep that credential with as few people as possible, in a secrets manager (hosting, D-018, is open), and treat any unexplained operator account as an incident.
  - **The two-person rule is only as strong as the independence of the two people.** Two operators who collude, or one person who controls both keys, defeat it. Keep keys with different people on different machines.
  - **The first two keys are trusted when they are registered** (section 6).
  - **Identity verification of the Owner is human.** Social engineering is the main risk: a convincing impersonator and two careless operators is an account takeover of a whole business.
  - **A stolen key file plus a guessed passphrase is that operator.** Use a long random passphrase and disable the operator at once if the machine is lost.
  - **No owner notification:** the Owner is not told when a code is issued (no email provider). The event is in the business's audit log, which nothing reads yet.
- **Codes are bearer secrets.** Anyone who sees a registration or recovery code before it is used can use it (registration codes only for their one email address). Hence the private channel, short life and single use.
- **Where the code lives:** it is printed once and never stored; the database keeps only a SHA-256. If it is lost, request and approve again (which cancels the first).
- **Single instance.** The application's rate limiting is in memory, so one API instance only (D-030). The operator commands are unaffected.
- **Not covered by automated tests:** the interactive passphrase prompt and key-file handling in the command-line wrapper run only on a real terminal; the key, signing, verification and command logic underneath are tested.

## 8. Dashboard sign-in for operators (D-071)

The web dashboard uses email + password + authenticator app (TOTP). The signed command line above is unchanged and still governs adding operators and Owner recovery.

**Setup (once per server).** Generate a key with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` and set it as `OPERATOR_MFA_KEY` in the host's secret store (Render environment). Never commit it and never put it in the database. Without it, operator sign-in answers 503.

**Your own first dashboard sign-in (once).** The operator already exists (`account bootstrap`, section 6). With their own key:

```
operator account set-credentials --key <key file> --handle <your handle> --email <email> --reason <text>
```

It prints a **temporary password once** (stdout) to the person who ran it. At first sign-in they must change it, enrol an authenticator and save the 10 one-time recovery codes (shown once). `set-credentials` works **only for your own handle and only the first time**. It refuses any other handle and refuses an operator who already has credentials.

**Credentials for another operator, or any reset (forgotten password, lost authenticator, first sign-in for a colleague): two operators (D-072).** The target is the person whose dashboard sign-in changes.

```
# 1. any active operator (the target may ask for their own) - nothing changes yet
operator account request-credential-reset --key <key file> --handle <target handle> --channel "<how you confirmed it is them>" --reason <text>
# 2. a DIFFERENT active operator (never the one who asked); no password exists yet
operator account approve-credential-reset --key <key file> --request-id <id> --note <text>
# 3. the target, with their OWN key, within 24 hours, once
operator account claim-credentials --key <key file> --request-id <id> [--email <email>]
```

The temporary password is printed **only** to the target in step 3; neither the requester nor the approver ever sees it. Step 3 replaces the password, clears the authenticator and recovery codes, and ends every dashboard session of the target. `--email` is needed only when the target has no dashboard credentials yet. A request lasts 24 hours; the approved claim lasts 24 hours and can be used once. To refuse or withdraw: `operator account reject-request` (a different operator) or `cancel-request` (the requester) with `--request-id` and `--note`. `operator requests --key <key file>` lists them. Each step is signed with that operator's key and `operator audit-verify` checks them: the audit shows the requester, the approver and the target.

If the target has lost their **signing key** as well, credentials cannot be reset: disable the operator and add a new one by the two-person add procedure (section 6).

**Changing your own password.** In the dashboard, with your current password **and a current authenticator code (or a recovery code)**. It ends all your sessions.

**Lost authenticator, still have a recovery code.** Sign in with the password and a recovery code. That consumes the code, **discards the old authenticator and all remaining recovery codes**, and takes you straight to enrolling a new authenticator, which issues 10 new recovery codes (save them). If you have neither the authenticator nor a recovery code, ask for a credential reset (two operators, above).

**Disabling an operator.** `operator account disable --key <key file> --handle <handle> --reason <text>` (existing command) now also ends their dashboard sessions at once; they cannot sign in again.

**Rotating `OPERATOR_MFA_KEY`.** 1) set `OPERATOR_MFA_KEY_PREVIOUS` to the current key and `OPERATOR_MFA_KEY` to a new one; restart. 2) Each operator's secret is re-encrypted with the new key the next time they complete a code check. 3) After every operator has signed in once (or been reset), remove `OPERATOR_MFA_KEY_PREVIOUS`. If the key is lost, nobody can sign in to the dashboard until credentials are reset with `set-credentials`; no business data is affected.

**Sessions.** 15 minutes idle, 8 hours at most; an operator can end all their sessions from the dashboard. **Audit.** Dashboard events are in `operator_audit` (unsigned; session-attributed); command-line events are signed (`operator audit-verify`). **Limits.** Rate limiting is in memory: run one API instance only.

## 9. Retention of dead dashboard sessions (D-075)

Dashboard sessions that were revoked or expired are kept for 90 days and can then be removed. This is a narrow exception under D-013 and removes nothing else.

```
# dry run (the default): counts only, nothing is deleted
operator sessions prune --key <key file> --older-than-days 90
# delete exactly those sessions
operator sessions prune --key <key file> --older-than-days 90 --apply
```

- `--older-than-days` is **required**; there is no default. 90 is the approved policy.
- Only sessions dead for **more than** that many days are removed; a session that can still be used is never touched.
- It prints counts only (eligible, revoked among them, deleted, still live, total) and writes a **signed** audit row with the same counts; it never shows a session id, operator or address.
- Run it **monthly**: first the dry run, read the counts, then `--apply`. It needs a person with their key (the passphrase is typed), so it is a calendar task, not a scheduled job. It uses the database-owner connection like the other operator commands; the application itself still cannot delete sessions.
