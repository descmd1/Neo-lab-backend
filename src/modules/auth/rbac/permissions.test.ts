import { describe, expect, it } from 'vitest';
import {
  can,
  isPermission,
  PERMISSIONS,
  permissionsFor,
  type Permission,
  type Role,
} from './permissions.js';

/**
 * D-012, written out independently of the implementation. If someone edits the permission table,
 * this file must be edited to match, which makes the change visible in review.
 */
const EXPECTED: Record<Permission, Record<Role, boolean>> = {
  'sale.record': { owner: true, manager: true, attendant: true },
  'stock.in': { owner: true, manager: true, attendant: false },
  'stock.spoilage': { owner: true, manager: true, attendant: true },
  'stock.adjust': { owner: true, manager: true, attendant: false },
  'count.enter': { owner: true, manager: true, attendant: true },
  'count.request_review': { owner: true, manager: true, attendant: true },
  'count.submit': { owner: true, manager: true, attendant: false },
  'cost.view': { owner: true, manager: true, attendant: false },
  'catalogue.write': { owner: true, manager: true, attendant: false },
  'record.archive': { owner: true, manager: true, attendant: false },
  'report.view': { owner: true, manager: true, attendant: false },
  'data.export': { owner: true, manager: true, attendant: false },
  'staff.manage_attendants': { owner: true, manager: true, attendant: false },
  'staff.manage_managers': { owner: true, manager: false, attendant: false },
  'business.settings': { owner: true, manager: true, attendant: false },
};

const ROLES: Role[] = ['owner', 'manager', 'attendant'];

describe('permission table (D-012)', () => {
  it('lists exactly the permissions this test knows about', () => {
    expect([...PERMISSIONS].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(PERMISSIONS.flatMap((p) => ROLES.map((r) => [p, r] as const)))(
    '%s for %s',
    (permission, role) => {
      expect(can(role, permission)).toBe(EXPECTED[permission][role]);
    },
  );

  it('owner and manager are identical except for managing managers', () => {
    const differ = PERMISSIONS.filter((p) => can('owner', p) !== can('manager', p));
    expect(differ).toEqual(['staff.manage_managers']);
  });

  it('an attendant has exactly four capabilities: sell, record spoilage, enter counts, send them for review', () => {
    expect(permissionsFor('attendant')).toEqual([
      'sale.record',
      'stock.spoilage',
      'count.enter',
      'count.request_review',
    ]);
  });

  it('sending a count for review never lets an attendant confirm one (D-067 keeps count.submit as it was)', () => {
    expect(ROLES.filter((r) => can(r, 'count.request_review'))).toEqual(ROLES);
    expect(ROLES.filter((r) => can(r, 'count.submit'))).toEqual(['owner', 'manager']);
  });

  it('an attendant can never see cost or delete/archive, whatever else changes', () => {
    expect(can('attendant', 'cost.view')).toBe(false);
    expect(can('attendant', 'record.archive')).toBe(false);
    expect(can('attendant', 'report.view')).toBe(false);
    expect(can('attendant', 'data.export')).toBe(false);
  });

  it('only the owner can manage managers', () => {
    expect(ROLES.filter((r) => can(r, 'staff.manage_managers'))).toEqual(['owner']);
  });

  it('permissionsFor returns each role’s permissions in the canonical order, without duplicates', () => {
    for (const role of ROLES) {
      const list = permissionsFor(role);
      expect(new Set(list).size).toBe(list.length);
      expect(list).toEqual(PERMISSIONS.filter((p) => EXPECTED[p][role]));
    }
  });

  it('isPermission rejects anything that is not a known permission', () => {
    expect(isPermission('sale.record')).toBe(true);
    for (const bad of ['', 'SALE.RECORD', 'admin', 'staff.*', '__proto__', 'constructor']) {
      expect(isPermission(bad), bad).toBe(false);
    }
  });
});
