import { User, UserRole, WorkspaceRole } from '@prisma/client';
import {
  effectiveRoleOf,
  effectiveUserRole,
  isEffectiveAdmin,
  isEffectiveManagerOrAdmin,
  stampEffectiveRole,
} from './effective-role';

/**
 * The effective-role rule: a customer org owner is STAFF globally and gets
 * their ADMIN abilities from the OWNER membership in THEIR workspace; a global
 * ADMIN (instance operator) is unchanged; a CLIENT is never raised.
 */
describe('effectiveUserRole', () => {
  it('raises STAFF to ADMIN for an OWNER or ADMIN membership', () => {
    expect(effectiveUserRole(UserRole.STAFF, WorkspaceRole.OWNER)).toBe(UserRole.ADMIN);
    expect(effectiveUserRole(UserRole.STAFF, WorkspaceRole.ADMIN)).toBe(UserRole.ADMIN);
    expect(effectiveUserRole(UserRole.MANAGER, WorkspaceRole.OWNER)).toBe(UserRole.ADMIN);
  });

  it('raises STAFF to MANAGER for a MANAGER membership, never lowers a MANAGER', () => {
    expect(effectiveUserRole(UserRole.STAFF, WorkspaceRole.MANAGER)).toBe(UserRole.MANAGER);
    expect(effectiveUserRole(UserRole.MANAGER, WorkspaceRole.MEMBER)).toBe(UserRole.MANAGER);
    expect(effectiveUserRole(UserRole.MANAGER, WorkspaceRole.MANAGER)).toBe(UserRole.MANAGER);
  });

  it('keeps the global role for MEMBER, VIEWER, GUEST and no membership', () => {
    for (const ws of [
      WorkspaceRole.MEMBER,
      WorkspaceRole.VIEWER,
      WorkspaceRole.GUEST,
      null,
      undefined,
    ]) {
      expect(effectiveUserRole(UserRole.STAFF, ws)).toBe(UserRole.STAFF);
    }
  });

  it('keeps a global ADMIN as ADMIN whatever the membership (operators)', () => {
    for (const ws of [WorkspaceRole.MEMBER, WorkspaceRole.GUEST, WorkspaceRole.VIEWER, null]) {
      expect(effectiveUserRole(UserRole.ADMIN, ws)).toBe(UserRole.ADMIN);
    }
  });

  it('never raises a CLIENT (portal identity)', () => {
    for (const ws of [WorkspaceRole.OWNER, WorkspaceRole.ADMIN, WorkspaceRole.MANAGER]) {
      expect(effectiveUserRole(UserRole.CLIENT, ws)).toBe(UserRole.CLIENT);
    }
  });
});

describe('effectiveRoleOf / stampEffectiveRole', () => {
  const staff = () => ({ role: UserRole.STAFF }) as User;

  it('falls back to the global role when nothing was stamped', () => {
    expect(effectiveRoleOf(staff())).toBe(UserRole.STAFF);
    expect(isEffectiveAdmin(staff())).toBe(false);
    expect(isEffectiveManagerOrAdmin(staff())).toBe(false);
  });

  it('stamps the workspace role and the effective role on the request user', () => {
    const user = staff();
    expect(stampEffectiveRole(user, WorkspaceRole.OWNER)).toBe(UserRole.ADMIN);
    expect((user as any).__workspaceRole).toBe(WorkspaceRole.OWNER);
    expect((user as any).__effectiveRole).toBe(UserRole.ADMIN);
    expect(effectiveRoleOf(user)).toBe(UserRole.ADMIN);
    expect(isEffectiveAdmin(user)).toBe(true);
    expect(isEffectiveManagerOrAdmin(user)).toBe(true);
    // The persisted global role is untouched.
    expect(user.role).toBe(UserRole.STAFF);
  });

  it('stamps null for a missing membership and leaves the global role effective', () => {
    const user = staff();
    expect(stampEffectiveRole(user, null)).toBe(UserRole.STAFF);
    expect((user as any).__workspaceRole).toBeNull();
    expect(isEffectiveManagerOrAdmin(user)).toBe(false);
  });
});
