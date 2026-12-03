import { hostname, userInfo } from 'node:os';
import pg from 'pg';
import { ConfigError, parseConfig } from '../src/platform/config/env.schema.js';
import {
  createRegistrationInvite,
  issueOwnerResetCode,
  listRegistrationInvites,
  OperatorError,
  revokeRegistrationInvite,
  type OperatorContext,
} from '../src/operator/commands.js';

/**
 * Operator commands (see docs/engineering/OPERATOR_RUNBOOK.md before using).
 *
 *   node dist/scripts/operator.js registration-invite create --note <text> --reason <text> [--email <addr>] [--days <n>]
 *   node dist/scripts/operator.js registration-invite revoke --id <uuid> --reason <text>
 *   node dist/scripts/operator.js registration-invite list
 *   node dist/scripts/operator.js owner-reset --email <addr> --reason <text> --verified-by <text>
 *
 * Connects with MIGRATION_DATABASE_URL (the schema-owner role) when set, otherwise DATABASE_URL.
 * The one-time code is the ONLY thing written to stdout; everything else goes to stderr, so
 * `... > code.txt` captures just the code. Every action is recorded in operator_audit.
 */
function parseFlags(args: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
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

async function main(): Promise<void> {
  const [group, maybeSub, ...rest] = process.argv.slice(2);
  const env = process.env;
  const config = parseConfig({
    ...env,
    DATABASE_URL: env.MIGRATION_DATABASE_URL ?? env.DATABASE_URL,
  });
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
    operator: `${userInfo().username}@${hostname()}`,
    now: () => new Date(),
  };
  try {
    if (group === 'registration-invite' && maybeSub === 'create') {
      const f = parseFlags(rest);
      const created = await createRegistrationInvite(ctx, {
        note: f.get('note') ?? '',
        reason: f.get('reason') ?? '',
        ...(f.has('email') ? { email: f.get('email') ?? '' } : {}),
        days: f.has('days') ? Number(f.get('days')) : config.auth.registrationInviteTtlDays,
      });
      info(
        `Registration code created (id ${created.id}), valid until ${created.expiresAt.toISOString()}.`,
      );
      info('Send it to the business owner over a private channel. It cannot be shown again.');
      process.stdout.write(`${created.code}\n`);
    } else if (group === 'registration-invite' && maybeSub === 'revoke') {
      const f = parseFlags(rest);
      await revokeRegistrationInvite(ctx, { id: f.get('id') ?? '', reason: f.get('reason') ?? '' });
      info('Registration code revoked.');
    } else if (group === 'registration-invite' && maybeSub === 'list') {
      for (const r of await listRegistrationInvites(ctx)) {
        info(
          [
            r.id,
            r.status,
            r.emailBound ? 'email-bound' : 'any-email',
            r.expiresAt.toISOString(),
            r.note,
          ].join('  '),
        );
      }
    } else if (group === 'owner-reset') {
      const f = parseFlags(maybeSub === undefined ? [] : [maybeSub, ...rest]);
      const issued = await issueOwnerResetCode(ctx, {
        email: f.get('email') ?? '',
        reason: f.get('reason') ?? '',
        verifiedBy: f.get('verified-by') ?? '',
        ttlHours: config.auth.resetCodeTtlHours,
      });
      info(`Reset code issued for ${issued.ownerName}, owner of "${issued.businessName}".`);
      info(`Valid until ${issued.expiresAt.toISOString()}. Any earlier unused code was cancelled.`);
      info('Give it to the owner over a different channel from the one they asked on.');
      info('They set their own password at POST /auth/reset-password; you never see it.');
      process.stdout.write(`${issued.code}\n`);
    } else {
      throw new OperatorError(
        'Usage: operator registration-invite <create|revoke|list> ... | operator owner-reset ...',
      );
    }
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  const message =
    err instanceof OperatorError || err instanceof ConfigError
      ? err.message
      : err instanceof Error
        ? err.message
        : 'failed';
  process.stderr.write(`Operator command failed: ${message}\n`);
  process.exit(1);
});
