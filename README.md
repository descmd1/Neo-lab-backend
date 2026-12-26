# Afro Food Inventory backend

NestJS (Fastify) + PostgreSQL + Kysely with hand-written SQL migrations. Planning and decisions live in `docs/engineering/` (start with `HANDOFF.md`).

## Local development

Requires Node >= 24.7 (`crypto.argon2`; `.nvmrc` pins 24), pnpm 9 and Docker.

Business sign-up is open (D-073): an operator-issued registration code is optional and does not control access. An Owner who loses their password is recovered by **two different, individually authenticated operators**. Both use `pnpm operator ...` (after `pnpm build`); each operator has their own signing key; see `docs/engineering/OPERATOR_RUNBOOK.md`. The permission model is in `docs/engineering/PERMISSIONS_MATRIX.md`.

```bash
pnpm install
cp .env.example .env          # placeholders only; never commit real secrets
pnpm db:up                    # PostgreSQL 17 in Docker on 127.0.0.1:54329
pnpm db:migrate               # applies migrations as the owner role, grants the runtime role
pnpm start:dev                # http://localhost:3000/health  /ready  /openapi.json
```

## Checks (same as CI)

```bash
pnpm format:check && pnpm lint && pnpm typecheck
pnpm test:unit
pnpm test:integration         # needs `pnpm db:up`; each test file gets its own throw-away database
pnpm build
pnpm openapi:check            # openapi/openapi.json is current
pnpm client:check             # clients/typescript/schema.d.ts is current
```

## Migrations

SQL files in `migrations/` (`NNNN_name.up.sql` + `.down.sql`). They are the only way the schema changes. Never run at app boot.

```bash
pnpm db:status | pnpm db:migrate | pnpm db:rollback    # rollback is refused in staging/production
```

## API contract and client

```bash
pnpm openapi:generate         # writes openapi/openapi.json (deterministic)
pnpm client:generate          # writes clients/typescript/schema.d.ts from the spec
```

The frontend imports `createApiClient` from `clients/typescript/index.ts` (typed `openapi-fetch` client). Errors are always `{ code, message, requestId, details? }`; see `src/platform/http/errors.ts`.
