import { describe, expect, it } from 'vitest';
import type { Role } from './permissions.js';
import {
  authorizeInvite,
  authorizeResetCode,
  authorizeStaffChange,
  type StaffChange,
  type StaffDecision,
  type StaffDenialReason,
} from './staff-policy.js';

const person = (id: string, role: Role) => ({ id, role });
const OWNER = person('owner-1', 'owner');
const MANAGER = person('manager-1', 'manager');
const MANAGER_B = person('manager-2', 'manager');
const ATTENDANT = person('attendant-1', 'attendant');
const ATTENDANT_B = person('attendant-2', 'attendant');

const allowed = (d: StaffDecision) => d.allowed;
const reason = (d: StaffDecision): StaffDenialReason | undefined =>
  d.allowed ? undefined : d.reason;

const RENAME: StaffChange = { displayName: 'New Name' };
const TO_MANAGER: StaffChange = { role: 'manager' };
const TO_ATTENDANT: StaffChange = { role: 'attendant' };
const DEACTIVATE: StaffChange = { status: 'deactivated' };
const REACTIVATE: StaffChange = { status: 'active' };

describe('authorizeStaffChange: another person is the target', () => {
  type Row = [
    string,
    ReturnType<typeof person>,
    ReturnType<typeof person>,
    StaffChange,
    boolean,
    StaffDenialReason?,
  ];
  const rows: Row[] = [
    // owner manages managers and attendants
    ['owner renames manager', OWNER, MANAGER, RENAME, true],
    ['owner demotes manager', OWNER, MANAGER, TO_ATTENDANT, true],
    ['owner deactivates manager', OWNER, MANAGER, DEACTIVATE, true],
    ['owner reactivates manager', OWNER, MANAGER, REACTIVATE, true],
    ['owner renames attendant', OWNER, ATTENDANT, RENAME, true],
    ['owner promotes attendant', OWNER, ATTENDANT, TO_MANAGER, true],
    ['owner deactivates attendant', OWNER, ATTENDANT, DEACTIVATE, true],
    ['owner reactivates attendant', OWNER, ATTENDANT, REACTIVATE, true],
    // manager manages attendants only, and cannot change roles
    ['manager renames attendant', MANAGER, ATTENDANT, RENAME, true],
    ['manager deactivates attendant', MANAGER, ATTENDANT, DEACTIVATE, true],
    ['manager reactivates attendant', MANAGER, ATTENDANT, REACTIVATE, true],
    [
      'manager "sets" an attendant to attendant (no change)',
      MANAGER,
      ATTENDANT,
      TO_ATTENDANT,
      true,
    ],
    [
      'manager promotes attendant',
      MANAGER,
      ATTENDANT,
      TO_MANAGER,
      false,
      'role_change_requires_owner',
    ],
    [
      'manager renames another manager',
      MANAGER,
      MANAGER_B,
      RENAME,
      false,
      'manager_requires_owner',
    ],
    [
      'manager demotes another manager',
      MANAGER,
      MANAGER_B,
      TO_ATTENDANT,
      false,
      'manager_requires_owner',
    ],
    [
      'manager deactivates another manager',
      MANAGER,
      MANAGER_B,
      DEACTIVATE,
      false,
      'manager_requires_owner',
    ],
    [
      'manager reactivates another manager',
      MANAGER,
      MANAGER_B,
      REACTIVATE,
      false,
      'manager_requires_owner',
    ],
    // nobody touches the owner through this API
    [
      'owner changes the owner',
      OWNER,
      person('owner-2', 'owner'),
      RENAME,
      false,
      'owner_is_immutable',
    ],
    ['manager renames the owner', MANAGER, OWNER, RENAME, false, 'owner_is_immutable'],
    ['manager deactivates the owner', MANAGER, OWNER, DEACTIVATE, false, 'owner_is_immutable'],
    ['manager demotes the owner', MANAGER, OWNER, TO_ATTENDANT, false, 'owner_is_immutable'],
    // attendants manage nobody
    ['attendant renames attendant', ATTENDANT, ATTENDANT_B, RENAME, false, 'not_staff_manager'],
    [
      'attendant promotes attendant',
      ATTENDANT,
      ATTENDANT_B,
      TO_MANAGER,
      false,
      'not_staff_manager',
    ],
    ['attendant deactivates manager', ATTENDANT, MANAGER, DEACTIVATE, false, 'not_staff_manager'],
    ['attendant renames owner', ATTENDANT, OWNER, RENAME, false, 'not_staff_manager'],
  ];

  it.each(rows)('%s', (_label, actor, target, change, ok, why) => {
    const d = authorizeStaffChange(actor, target, change);
    expect(allowed(d)).toBe(ok);
    expect(reason(d)).toBe(why);
  });
});

describe('authorizeStaffChange: the actor is the target', () => {
  it('anyone who manages staff may rename themselves', () => {
    for (const me of [OWNER, MANAGER]) {
      expect(allowed(authorizeStaffChange(me, me, RENAME)), me.role).toBe(true);
    }
  });

  it('an attendant may not edit themselves through the staff API', () => {
    expect(reason(authorizeStaffChange(ATTENDANT, ATTENDANT, RENAME))).toBe('not_staff_manager');
  });

  it('nobody may change their own role (no self-promotion, no self-demotion)', () => {
    expect(reason(authorizeStaffChange(MANAGER, MANAGER, TO_ATTENDANT))).toBe('self_role_change');
    expect(reason(authorizeStaffChange(MANAGER, MANAGER, TO_MANAGER))).toBe(
      'manager_requires_owner',
    );
    expect(reason(authorizeStaffChange(OWNER, OWNER, TO_MANAGER))).toBe('owner_is_immutable');
  });

  it('nobody may deactivate themselves, and it is an ordinary refusal not an escalation', () => {
    for (const me of [MANAGER, ATTENDANT_B]) {
      const d = authorizeStaffChange(me, me, DEACTIVATE);
      expect(allowed(d)).toBe(false);
    }
    expect(reason(authorizeStaffChange(MANAGER, MANAGER, DEACTIVATE))).toBe('self_deactivation');
    expect(reason(authorizeStaffChange(OWNER, OWNER, DEACTIVATE))).toBe('owner_is_immutable');
  });

  it('a self rename combined with anything else is judged by the stricter rules', () => {
    expect(
      allowed(authorizeStaffChange(MANAGER, MANAGER, { displayName: 'x', role: 'attendant' })),
    ).toBe(false);
    expect(
      allowed(authorizeStaffChange(MANAGER, MANAGER, { displayName: 'x', status: 'deactivated' })),
    ).toBe(false);
  });
});

describe('escalation flag (what the audit log calls privilege_escalation_denied)', () => {
  it('is set for attempts to reach managers, the owner or roles', () => {
    const escalations: StaffDecision[] = [
      authorizeStaffChange(MANAGER, MANAGER_B, RENAME),
      authorizeStaffChange(MANAGER, OWNER, DEACTIVATE),
      authorizeStaffChange(MANAGER, ATTENDANT, TO_MANAGER),
      authorizeStaffChange(MANAGER, MANAGER, TO_ATTENDANT),
      authorizeInvite('manager', 'manager'),
      authorizeResetCode(MANAGER, MANAGER_B),
      authorizeResetCode(MANAGER, OWNER),
    ];
    for (const d of escalations) {
      expect(d.allowed).toBe(false);
      expect(!d.allowed && d.escalation).toBe(true);
    }
  });

  it('is not set for ordinary refusals', () => {
    const ordinary: StaffDecision[] = [
      authorizeStaffChange(ATTENDANT, ATTENDANT_B, RENAME),
      authorizeStaffChange(MANAGER, MANAGER, DEACTIVATE),
      authorizeInvite('attendant', 'attendant'),
      authorizeResetCode(MANAGER, MANAGER),
    ];
    for (const d of ordinary) {
      expect(d.allowed).toBe(false);
      expect(!d.allowed && d.escalation).toBe(false);
    }
  });
});

describe('authorizeInvite', () => {
  it.each([
    ['owner', 'attendant', true],
    ['owner', 'manager', true],
    ['manager', 'attendant', true],
    ['manager', 'manager', false],
    ['attendant', 'attendant', false],
    ['attendant', 'manager', false],
  ] as const)('%s inviting a %s: %s', (actor, invited, ok) => {
    expect(allowed(authorizeInvite(actor, invited))).toBe(ok);
  });

  it('there is no way to invite an owner (the type does not allow it)', () => {
    // @ts-expect-error 'owner' is not an assignable invite role
    expect(() => authorizeInvite('owner', 'owner')).not.toThrow();
  });
});

describe('authorizeResetCode', () => {
  it.each([
    ['owner resets attendant', OWNER, ATTENDANT, true],
    ['owner resets manager', OWNER, MANAGER, true],
    ['manager resets attendant', MANAGER, ATTENDANT, true],
    ['manager resets another manager', MANAGER, MANAGER_B, false],
    ['manager resets the owner', MANAGER, OWNER, false],
    ['manager resets themselves', MANAGER, MANAGER, false],
    ['owner resets themselves', OWNER, OWNER, false],
    ['attendant resets anyone', ATTENDANT, ATTENDANT_B, false],
  ] as const)('%s: %s', (_label, actor, target, ok) => {
    expect(allowed(authorizeResetCode(actor, target))).toBe(ok);
  });
});
