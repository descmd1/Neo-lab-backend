import { readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import pg from 'pg';
import { ConfigError, parseConfig } from '../src/platform/config/env.schema.js';
import { PasswordService } from '../src/modules/auth/password.service.js';
import {
  approveAddOperator,
  approveCredentialReset,
  claimCredentialReset,
  requestCredentialReset,
  approveOwnerRecovery,
  bootstrapOperator,
  createRegistrationInvite,
  decideRequest,
  disableOperator,
  listOperators,
  listRegistrationInvites,
  listRequests,
  parsePruneDays,
  pruneOperatorSessions,
  OperatorError,
  requestAddOperator,
  requestOwnerRecovery,
  revokeRegistrationInvite,
  setOperatorCredentials,
  verifyOperatorAudit,
  type OperatorContext,
} from '../src/operator/commands.js';
import {
  decryptOperatorKey,
  encryptOperatorKey,
  formatFingerprint,
  generateOperatorKey,
  KeyError,
  checkPassphrase,
} from '../src/operator/keys.js';

/**
 * Operator commands. Read docs/engineering/OPERATOR_RUNBOOK.md before using.
 *
 *   operator keygen --out <file>                       (once per person, on your own machine)
 *   operator account bootstrap --handle H --name N --public-key K --fingerprint F --reason R
 *   operator account list
 *   operator account request-add --key <file> --handle H --name N --public-key K --fingerprint F --reason R
 *   operator account approve-add --key <file> --request-id ID --fingerprint F --note N
 *   operator account disable --key <file> --handle H --reason R
 *   operator account set-credentials --key <file> --handle H --email E --reason R   (YOUR OWN first dashboard sign-in; D-071)
 *   operator account request-credential-reset --key <file> --handle H --channel C --reason R   (D-072)
 *   operator account approve-credential-reset --key <file> --request-id ID --note N   (a DIFFERENT operator)
 *   operator account claim-credentials --key <file> --request-id ID [--email E]   (the target operator, once)
 *   operator account reject-request|cancel-request --key <file> --request-id ID --note N
 *   operator owner-reset request --key <file> --email E --channel C --reason R
 *   operator owner-reset approve --key <file> --request-id ID --note N      (a DIFFERENT operator)
 *   operator owner-reset reject|cancel --key <file> --request-id ID --note N
 *   operator requests --key <file>
 *   operator registration-invite create --key <file> --note N --reason R --email E [--days D]
 *   operator registration-invite revoke --key <file> --id ID --reason R
 *   operator registration-invite list --key <file>
 *   operator sessions prune --key <file> --older-than-days N [--apply]   (D-073; dry run unless --apply)
 *   operator audit-verify
 *
 * Your key file is protected by a passphrase that is asked for on the terminal (never taken from an
 * argument, so it cannot end up in shell history or a process list). The database credential
 * (MIGRATION_DATABASE_URL, else DATABASE_URL) only provides a connection: who you are is decided
 * by your key. The one-time code is the ONLY thing written to stdout; everything else goes to
 * stderr.
 */
function parseFlags(args: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    // `--apply` is the one switch that takes no value (it turns a dry run into a real deletion)
    if (key === '--apply') {
      flags.set('apply', 'true');
      i -= 1;
      continue;
    }
    const value = args[i + 1];
    if (key === undefined || !key.startsWith('--') || value === undefined) {
      throw new OperatorError(`Expected "--name value" pairs, got "${key ?? ''}".`);
    }
    flags.set(key.slice(2), value);
  }
  return flags;
}

const info = (text: string): void => {
  process.stderr.write(`${text}\n`);
};

/** Reads a line from the terminal without echoing it. Refuses when there is no terminal. */
function askHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    throw new OperatorError(
      'A passphrase can only be typed on a terminal. It is never read from arguments, files or pipes.',
    );
  }
  return new Promise((resolve, reject) => {
    process.stderr.write(prompt);
    let text = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const finish = (): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          finish();
          resolve(text);
          return;
        }
        if (ch === '\u0003') {
          finish();
          reject(new OperatorError('Cancelled.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') text = Array.from(text).slice(0, -1).join('');
        else text += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function loadKey(flags: Map<string, string>): Promise<NonNullable<OperatorContext['key']>> {
  const file = flags.get('key') ?? process.env.OPERATOR_KEY_FILE;
  if (file === undefined || file === '') {
    throw new OperatorError(
      'This command needs your key file: --key <file> (or OPERATOR_KEY_FILE).',
    );
  }
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new OperatorError(`Cannot read the key file ${file}.`);
  }
  return decryptOperatorKey(text, await askHidden('Key passphrase: '));
}

async function keygen(flags: Map<string, string>): Promise<void> {
  const out = flags.get('out');
  if (out === undefined || out === '') throw new OperatorError('keygen needs --out <file>.');
  const first = await askHidden('Choose a passphrase (at least 14 characters): ');
  checkPassphrase(first);
  if (first !== (await askHidden('Repeat the passphrase: '))) {
    throw new OperatorError('The passphrases differ.');
  }
  const key = generateOperatorKey();
  try {
    writeFileSync(out, encryptOperatorKey(key, first), { flag: 'wx', mode: 0o600 });
  } catch {
    throw new OperatorError(`Cannot create ${out} (does it already exist?).`);
  }
  info(`Key file written to ${out}. Keep it on your own machine; back it up; never share it.`);
  info(
    'If you lose the file or the passphrase, nobody can recover it: a new key is registered instead.',
  );
  info(`Fingerprint: ${formatFingerprint(key.fingerprint)}`);
  info(
    'Give the two operators who will register you the public key and read the fingerprint out loud.',
  );
  process.stdout.write(`${key.publicKey}\n`);
}

async function main(): Promise<void> {
  const [group, sub, ...rest] = process.argv.slice(2);
  if (group === 'keygen') {
    await keygen(parseFlags(sub === undefined ? [] : [sub, ...rest]));
    return;
  }
  const env = process.env;
  const config = parseConfig({
    ...env,
    DATABASE_URL: env.MIGRATION_DATABASE_URL ?? env.DATABASE_URL,
  });
  // `requests` and `audit-verify` have no sub-command: their first argument is already a flag
  const flagArgs = (): Map<string, string> =>
    parseFlags(
      group === 'requests' || group === 'audit-verify'
        ? [sub, ...rest].filter((x): x is string => x !== undefined)
        : rest,
    );
  // the passphrase is asked before any database connection is opened
  const needsKey = !(
    group === 'audit-verify' ||
    (group === 'account' && (sub === 'bootstrap' || sub === 'list'))
  );
  const flags = needsKey ? flagArgs() : new Map<string, string>();
  // validate the retention period before asking for the passphrase: there is no default
  const pruneDays =
    group === 'sessions' && sub === 'prune' ? parsePruneDays(flags.get('older-than-days')) : 0;
  const key = needsKey ? await loadKey(flags) : undefined;

  const client = new pg.Client({
    connectionString: config.database.url,
    ssl:
      config.database.ssl === 'disable'
        ? false
        : { rejectUnauthorized: config.database.ssl === 'verify-full' },
  });
  await client.connect();
  const ctx: OperatorContext = {
    client,
    origin: hostname(),
    hashPassword: (password) => new PasswordService(config).hash(password),
    now: () => new Date(),
    ...(key === undefined ? {} : { key }),
  };
  const f = needsKey ? flags : flagArgs();
  const text = (name: string): string => f.get(name) ?? '';
  try {
    if (group === 'registration-invite' && sub === 'create') {
      const created = await createRegistrationInvite(ctx, {
        note: text('note'),
        reason: text('reason'),
        email: text('email'),
        days: f.has('days') ? Number(f.get('days')) : config.auth.registrationInviteTtlDays,
      });
      info(
        `Registration code created (id ${created.id}) for ${created.boundEmail}, valid until ${created.expiresAt.toISOString()}.`,
      );
      info('Send it to the business owner over a private channel. It cannot be shown again.');
      process.stdout.write(`${created.code}\n`);
    } else if (group === 'registration-invite' && sub === 'revoke') {
      await revokeRegistrationInvite(ctx, { id: text('id'), reason: text('reason') });
      info('Registration code revoked.');
    } else if (group === 'registration-invite' && sub === 'list') {
      for (const r of await listRegistrationInvites(ctx)) {
        info(
          [
            r.id,
            r.status,
            r.boundEmail ?? '(legacy, unbound)',
            r.expiresAt.toISOString(),
            r.note,
          ].join('  '),
        );
      }
    } else if (group === 'account' && sub === 'bootstrap') {
      const row = await bootstrapOperator(ctx, {
        handle: text('handle'),
        displayName: text('name'),
        publicKey: text('public-key'),
        fingerprint: text('fingerprint'),
        reason: text('reason'),
      });
      info(`Operator ${row.handle} registered (bootstrap).`);
    } else if (group === 'account' && sub === 'list') {
      for (const o of await listOperators(ctx)) {
        info(
          [o.handle, o.status, o.displayName, formatFingerprint(o.fingerprint), o.addedVia].join(
            '  ',
          ),
        );
      }
    } else if (group === 'account' && sub === 'request-add') {
      const r = await requestAddOperator(ctx, {
        handle: text('handle'),
        displayName: text('name'),
        publicKey: text('public-key'),
        fingerprint: text('fingerprint'),
        reason: text('reason'),
      });
      info(`Request ${r.requestId} created, open until ${r.expiresAt.toISOString()}.`);
      info('A different operator must approve it: account approve-add.');
    } else if (group === 'account' && sub === 'approve-add') {
      const row = await approveAddOperator(ctx, {
        requestId: text('request-id'),
        fingerprint: text('fingerprint'),
        note: text('note'),
      });
      info(`Operator ${row.handle} is now registered.`);
    } else if (group === 'account' && sub === 'set-credentials') {
      const r = await setOperatorCredentials(ctx, {
        handle: text('handle'),
        email: text('email'),
        reason: text('reason'),
      });
      info(
        r.reset
          ? 'Credentials RESET: password replaced, authenticator cleared, sessions ended.'
          : 'Dashboard credentials created.',
      );
      info(
        'The temporary password below is shown once. Give it to the operator privately; they must change it at first sign-in and enrol an authenticator.',
      );
      process.stdout.write(`${r.temporaryPassword}\n`);
    } else if (group === 'account' && sub === 'request-credential-reset') {
      const r = await requestCredentialReset(ctx, {
        handle: text('handle'),
        channel: text('channel'),
        reason: text('reason'),
      });
      info(
        `Credential reset requested for ${r.targetHandle}. Request ${r.requestId}, open until ${r.expiresAt.toISOString()}.`,
      );
      info(
        'A DIFFERENT operator must approve it: account approve-credential-reset --request-id ...',
      );
      if (r.otherActiveOperators === 0)
        info('WARNING: there is no other active operator. The request will wait and then expire.');
    } else if (group === 'account' && sub === 'approve-credential-reset') {
      const r = await approveCredentialReset(ctx, {
        requestId: text('request-id'),
        note: text('note'),
      });
      info(`Approved (requested by ${r.requestedBy}). No password exists yet.`);
      info(
        `${r.targetHandle} must run account claim-credentials --request-id ... with their own key before ${r.claimUntil.toISOString()}.`,
      );
    } else if (group === 'account' && sub === 'claim-credentials') {
      const email = f.get('email');
      const r = await claimCredentialReset(ctx, {
        requestId: text('request-id'),
        ...(email === undefined ? {} : { email }),
      });
      info(
        `Credentials reset (requested by ${r.requestedBy}, approved by ${r.approvedBy}). Your authenticator and sessions were cleared.`,
      );
      info(
        'The temporary password below is shown once, only to you. Change it at your first sign-in and enrol a new authenticator.',
      );
      process.stdout.write(`${r.temporaryPassword}\n`);
    } else if (group === 'account' && (sub === 'reject-request' || sub === 'cancel-request')) {
      await decideRequest(ctx, {
        requestId: text('request-id'),
        decision: sub === 'reject-request' ? 'rejected' : 'cancelled',
        note: text('note'),
      });
      info(`Request ${sub === 'reject-request' ? 'rejected' : 'cancelled'}.`);
    } else if (group === 'sessions' && sub === 'prune') {
      const apply = f.get('apply') === 'true';
      const r = await pruneOperatorSessions(ctx, { olderThanDays: pruneDays, apply });
      info(
        `Session retention ${r.mode === 'applied' ? 'APPLIED' : 'DRY RUN (nothing deleted)'}: sessions dead for more than ${r.olderThanDays} days (before ${r.cutoff.toISOString()}).`,
      );
      info(
        `Eligible: ${r.eligible} (${r.eligibleRevoked} revoked, ${r.eligible - r.eligibleRevoked} expired). Deleted: ${r.deleted}. Still live (never touched): ${r.liveSessions}. Total before: ${r.totalSessions}.`,
      );
      if (!apply) info('Add --apply to delete exactly the eligible sessions.');
    } else if (group === 'account' && sub === 'disable') {
      await disableOperator(ctx, { handle: text('handle'), reason: text('reason') });
      info('Operator disabled. This cannot be undone; a new key must be registered.');
    } else if (group === 'owner-reset' && sub === 'request') {
      const r = await requestOwnerRecovery(ctx, {
        email: text('email'),
        reason: text('reason'),
        channel: text('channel'),
      });
      info(`Recovery requested for ${r.ownerName}, owner of "${r.businessName}".`);
      info(`Request ${r.requestId}, open until ${r.expiresAt.toISOString()}. No code exists yet.`);
      info('A DIFFERENT operator must approve it: owner-reset approve --request-id ...');
      if (r.otherActiveOperators === 0) {
        info('WARNING: there is no other active operator. The request will wait and then expire.');
      }
    } else if (group === 'owner-reset' && sub === 'approve') {
      const issued = await approveOwnerRecovery(ctx, {
        requestId: text('request-id'),
        note: text('note'),
        ttlHours: config.auth.resetCodeTtlHours,
      });
      info(`Reset code issued for ${issued.ownerName}, owner of "${issued.businessName}".`);
      info(`Requested by ${issued.requestedBy}, approved by ${issued.approvedBy}.`);
      info(`Valid until ${issued.expiresAt.toISOString()}. Any earlier unused code was cancelled.`);
      info('Give it to the owner over a different channel from the one they asked on.');
      info('They set their own password at POST /auth/reset-password; you never see it.');
      process.stdout.write(`${issued.code}\n`);
    } else if (group === 'owner-reset' && (sub === 'reject' || sub === 'cancel')) {
      await decideRequest(ctx, {
        requestId: text('request-id'),
        decision: sub === 'reject' ? 'rejected' : 'cancelled',
        note: text('note'),
      });
      info(`Request ${sub === 'reject' ? 'rejected' : 'cancelled'}.`);
    } else if (group === 'requests') {
      for (const r of await listRequests(ctx)) {
        info(
          [
            r.id,
            r.kind,
            r.status,
            `by ${r.requestedBy}`,
            r.decidedBy === null ? '' : `decided by ${r.decidedBy}`,
            r.subject,
            r.channel ?? '',
            `until ${r.expiresAt.toISOString()}`,
          ]
            .filter((x) => x !== '')
            .join('  '),
        );
      }
    } else if (group === 'audit-verify') {
      const v = await verifyOperatorAudit(client);
      info(`Checked ${v.checkedAudit} signed audit rows and ${v.checkedRequests} requests.`);
      for (const p of v.problems) info(`PROBLEM: ${p}`);
      if (v.problems.length > 0) process.exitCode = 2;
      else info('All signatures verify.');
    } else {
      throw new OperatorError(
        'Usage: operator keygen | account ... | owner-reset request|approve|reject|cancel ... | requests | registration-invite ... | audit-verify (see the runbook)',
      );
    }
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  const message =
    err instanceof OperatorError || err instanceof ConfigError || err instanceof KeyError
      ? err.message
      : err instanceof Error
        ? err.message
        : 'failed';
  process.stderr.write(`Operator command failed: ${message}\n`);
  process.exit(1);
});
