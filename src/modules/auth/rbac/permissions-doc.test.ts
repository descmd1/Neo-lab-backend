import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { can, PERMISSIONS, type Permission, type Role } from './permissions.js';

/** docs/engineering/PERMISSIONS_MATRIX.md must say exactly what the code enforces. */
const DOC = path.resolve(import.meta.dirname, '../../../../docs/engineering/PERMISSIONS_MATRIX.md');
const ROW = /^\|\s*`([a-z_.]+)`\s*\|\s*(yes|no)\s*\|\s*(yes|no)\s*\|\s*(yes|no)\s*\|/;

describe('PERMISSIONS_MATRIX.md', () => {
  it('lists every permission with the same yes/no per role as the code, and nothing else', async () => {
    const text = await readFile(DOC, 'utf8');
    const rows = text
      .split('\n')
      .map((line) => ROW.exec(line))
      .filter((m): m is RegExpExecArray => m !== null);
    expect(rows.map((m) => m[1]).sort()).toEqual([...PERMISSIONS].sort());
    const roles: Role[] = ['owner', 'manager', 'attendant'];
    for (const m of rows) {
      roles.forEach((role, i) => {
        const documented = m[2 + i] === 'yes';
        expect(documented, `${m[1]} for ${role}`).toBe(can(role, m[1] as Permission));
      });
    }
  });

  it('marks the three pilot attendant restrictions, and the code enforces them', async () => {
    const text = await readFile(DOC, 'utf8');
    for (const p of ['stock.in', 'stock.adjust', 'count.submit'] as const) {
      const line = text.split('\n').find((l) => l.includes(`\`${p}\``)) ?? '';
      expect(line, p).toContain('Pilot restriction');
      expect(can('attendant', p)).toBe(false);
    }
  });
});
