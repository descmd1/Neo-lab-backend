import type { Role } from '../../../platform/database/db-types.js';

export type { Role };

/**
 * The permission table of decision D-012. It is the single place that says what each role may do;
 * guards, the response redactor and the tests all read it.
 *
 * Principle: Owner and Manager are identical for normal operations. The only Owner-only capability
 * is managing Managers (`staff.manage_managers`). Attendants get exactly the three capabilities
 * listed below and never see cost, margin or value, never delete or archive.
 */
export const PERMISSIONS = [
  'sale.record',
  'stock.in',
  'stock.spoilage',
  'stock.adjust',
  'count.enter',
  // DEF-028 (D-067, amends D-012): send your own finished count for an Owner or Manager to confirm
  'count.request_review',
  'count.submit',
  'cost.view',
  'catalogue.write',
  'record.archive',
  'report.view',
  'data.export',
  'staff.manage_attendants',
  'staff.manage_managers',
  'business.settings',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const ATTENDANT: readonly Permission[] = [
  'sale.record',
  'stock.spoilage',
  'count.enter',
  'count.request_review',
];
const OWNER_ONLY: readonly Permission[] = ['staff.manage_managers'];

const BY_ROLE: Record<Role, ReadonlySet<Permission>> = {
  owner: new Set(PERMISSIONS),
  manager: new Set(PERMISSIONS.filter((p) => !OWNER_ONLY.includes(p))),
  attendant: new Set(ATTENDANT),
};

export function can(role: Role, permission: Permission): boolean {
  return BY_ROLE[role].has(permission);
}

/** Stable, ordered list (what `GET /me` returns so the client can hide actions it cannot use). */
export function permissionsFor(role: Role): Permission[] {
  return PERMISSIONS.filter((p) => BY_ROLE[role].has(p));
}

export function isPermission(value: string): value is Permission {
  return (PERMISSIONS as readonly string[]).includes(value);
}
