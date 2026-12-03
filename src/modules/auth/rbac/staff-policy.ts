import type { Role } from './permissions.js';

/**
 * Who may manage whom (decision D-012). Pure functions so every rule is unit-testable.
 *
 *  - Owner and Manager may invite, edit, deactivate and reset **attendants**.
 *  - Only the Owner may invite, edit, promote, demote, deactivate or reset **managers**.
 *  - The Owner account is immutable through the staff API; ownership transfer is out of P0 scope.
 *  - Nobody changes their own role or deactivates themselves. A manager or owner may correct their
 *    own display name. Attendants manage nobody.
 */

export type StaffDenialReason =
  | 'not_staff_manager'
  | 'owner_is_immutable'
  | 'manager_requires_owner'
  | 'role_change_requires_owner'
  | 'self_role_change'
  | 'self_deactivation'
  | 'self_reset';

export type StaffDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: StaffDenialReason;
      /** an attempt to touch the owner/managers or to change a role: recorded as an escalation */
      escalation: boolean;
    };

export interface StaffActor {
  id: string;
  role: Role;
}

export interface StaffTarget {
  id: string;
  role: Role;
}

export interface StaffChange {
  /** new role; only 'manager' and 'attendant' exist as assignable roles */
  role?: 'manager' | 'attendant';
  status?: 'active' | 'deactivated';
  displayName?: string;
}

const deny = (reason: StaffDenialReason, escalation: boolean): StaffDecision => ({
  allowed: false,
  reason,
  escalation,
});
const ALLOW: StaffDecision = { allowed: true };

export function authorizeStaffChange(
  actor: StaffActor,
  target: StaffTarget,
  change: StaffChange,
): StaffDecision {
  if (actor.role === 'attendant') return deny('not_staff_manager', false);
  // anyone who manages staff may correct their own display name (and nothing else about themselves)
  if (actor.id === target.id && change.role === undefined && change.status === undefined) {
    return ALLOW;
  }
  if (target.role === 'owner') return deny('owner_is_immutable', true);
  const changesRole = change.role !== undefined && change.role !== target.role;
  if (changesRole && actor.id === target.id) return deny('self_role_change', true);
  if (change.status === 'deactivated' && actor.id === target.id) {
    return deny('self_deactivation', false);
  }
  if (target.role === 'manager' && actor.role !== 'owner') {
    return deny('manager_requires_owner', true);
  }
  if (changesRole && actor.role !== 'owner') return deny('role_change_requires_owner', true);
  return ALLOW;
}

export function authorizeInvite(
  actorRole: Role,
  inviteRole: 'manager' | 'attendant',
): StaffDecision {
  if (actorRole === 'attendant') return deny('not_staff_manager', false);
  if (inviteRole === 'manager' && actorRole !== 'owner') {
    return deny('manager_requires_owner', true);
  }
  return ALLOW;
}

/** Issuing a password-reset code for someone else (people reset their own password themselves). */
export function authorizeResetCode(actor: StaffActor, target: StaffTarget): StaffDecision {
  if (actor.role === 'attendant') return deny('not_staff_manager', false);
  if (target.role === 'owner') return deny('owner_is_immutable', true);
  if (actor.id === target.id) return deny('self_reset', false);
  if (target.role === 'manager' && actor.role !== 'owner') {
    return deny('manager_requires_owner', true);
  }
  return ALLOW;
}
