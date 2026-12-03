import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/test-db.js';

/**
 * src/platform/database/db-types.ts is hand-maintained. This test parses it and compares every
 * table type with information_schema (column set and nullability), so a migration that changes a
 * column without updating the Kysely types fails CI.
 */

const typesPath = path.resolve(import.meta.dirname, '../../src/platform/database/db-types.ts');

interface ParsedColumn {
  name: string;
  nullable: boolean;
}

function snake(pascal: string): string {
  return pascal.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function parseTables(source: string): Map<string, ParsedColumn[]> {
  const tables = new Map<string, ParsedColumn[]>();
  const interfaceRe = /export interface (\w+)Table \{([\s\S]*?)\n\}/g;
  for (const m of source.matchAll(interfaceRe)) {
    const table = snake(m[1] ?? '');
    const body = m[2] ?? '';
    // split into top-level members: a member starts at 2-space indentation with "name:"
    const members = body.split(/\n(?= {2}\w+:)/).map((s) => s.trim());
    const cols: ParsedColumn[] = [];
    for (const member of members) {
      const nameMatch = /^(\w+):\s*([\s\S]*)$/.exec(member);
      if (nameMatch === null) continue;
      const [, name = '', type = ''] = nameMatch;
      cols.push({ name, nullable: /\bnull\b/.test(type) });
    }
    tables.set(table, cols);
  }
  tables.delete('db');
  return tables;
}

describe('Kysely table types match the migrated schema', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
  });
  afterAll(async () => {
    await db.drop();
  });

  it('covers every application table and no more', async () => {
    const parsed = parseTables(await readFile(typesPath, 'utf8'));
    const c = await db.ownerClient();
    try {
      const r = await c.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name <> 'schema_migrations' ORDER BY 1`,
      );
      expect([...parsed.keys()].sort()).toEqual(r.rows.map((x) => x.table_name));
    } finally {
      await c.end();
    }
  });

  it('has identical columns and nullability for every table', async () => {
    const parsed = parseTables(await readFile(typesPath, 'utf8'));
    const c = await db.ownerClient();
    try {
      for (const [table, cols] of parsed) {
        const r = await c.query<{ column_name: string; is_nullable: string }>(
          `SELECT column_name, is_nullable FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`,
          [table],
        );
        const actual = r.rows.map((x) => `${x.column_name}:${x.is_nullable === 'YES'}`);
        const declared = cols.map((x) => `${x.name}:${x.nullable}`).sort();
        expect(declared, `table ${table}`).toEqual(actual);
      }
    } finally {
      await c.end();
    }
  });
});
