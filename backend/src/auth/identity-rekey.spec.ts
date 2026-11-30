import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { resolveMembershipConflict } from './identity-rekey';

const facts = (over: Partial<Parameters<typeof resolveMembershipConflict>[0]>) => ({
  role: WorkspaceRole.MEMBER,
  status: MembershipStatus.ACTIVE,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  revokedAt: null,
  ...over,
});

describe('resolveMembershipConflict (POREM-R4-3: a merge never moves the fence back)', () => {
  it('two tombstones keep the LATER revokedAt', () => {
    const kept = facts({
      status: MembershipStatus.REVOKED,
      revokedAt: new Date('2026-01-01T00:00:00Z'),
    });
    const moved = facts({
      status: MembershipStatus.REVOKED,
      revokedAt: new Date('2026-06-01T00:00:00Z'),
    });
    expect(resolveMembershipConflict(kept, moved).revokedAt).toEqual(
      new Date('2026-06-01T00:00:00Z'),
    );
    // and symmetrically when the kept row is the later one
    expect(resolveMembershipConflict(moved, kept).revokedAt).toEqual(
      new Date('2026-06-01T00:00:00Z'),
    );
  });

  it('a NULL stamp counts as now: it wins over any past stamp (fails closed)', () => {
    const keptNull = facts({ status: MembershipStatus.REVOKED, revokedAt: null });
    const moved = facts({
      status: MembershipStatus.REVOKED,
      revokedAt: new Date('2026-06-01T00:00:00Z'),
    });
    expect(resolveMembershipConflict(keptNull, moved).revokedAt).toBeNull();
    expect(resolveMembershipConflict(moved, keptNull).revokedAt).toBeNull();
  });

  it('a REVOKED row wins over an ACTIVE/SUSPENDED row and carries its own stamp', () => {
    const revoked = facts({
      status: MembershipStatus.REVOKED,
      revokedAt: new Date('2026-03-01T00:00:00Z'),
    });
    const active = facts({ status: MembershipStatus.ACTIVE });
    expect(resolveMembershipConflict(active, revoked)).toMatchObject({
      status: MembershipStatus.REVOKED,
      revokedAt: new Date('2026-03-01T00:00:00Z'),
    });
    expect(resolveMembershipConflict(revoked, active)).toMatchObject({
      status: MembershipStatus.REVOKED,
      revokedAt: new Date('2026-03-01T00:00:00Z'),
    });
  });

  it('two ACTIVE rows keep the stronger role and clear the fence', () => {
    const kept = facts({ role: WorkspaceRole.MEMBER, revokedAt: new Date('2026-02-01T00:00:00Z') });
    const moved = facts({ role: WorkspaceRole.ADMIN });
    expect(resolveMembershipConflict(kept, moved)).toMatchObject({
      status: MembershipStatus.ACTIVE,
      role: WorkspaceRole.ADMIN,
      revokedAt: null,
    });
  });
});
