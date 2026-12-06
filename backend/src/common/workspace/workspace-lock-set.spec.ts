import { MembershipStatus } from '@prisma/client';
import { WorkspaceLockSetChanged, WorkspaceLocks, membershipCanVeto } from './workspace-lock-set';

/**
 * Unit pins for the PO-231 lock set. Real locking, ordering and the create
 * races are proven against PostgreSQL in
 * tests/integration/auth/sso-workspace-lock-set.integration.test.ts.
 */

const row = (id: string, status = 'active') => ({
  id,
  status,
  slug: `slug-${id}`,
  displayName: id,
  orgId: null,
});

const problemCode = (fn: () => void): string => {
  try {
    fn();
    return 'ok';
  } catch (e: any) {
    if (e instanceof WorkspaceLockSetChanged) return `restart ${e.workspaceIds.join(',')}`;
    const body = e?.getResponse?.();
    return `${e?.getStatus?.()} ${body?.code ?? body?.error ?? e?.message}`;
  }
};

describe('r2: which memberships can veto (membershipCanVeto / requireMembershipsOpen)', () => {
  it('every status but REVOKED vetoes', () => {
    expect(membershipCanVeto({ status: MembershipStatus.ACTIVE })).toBe(true);
    expect(membershipCanVeto({ status: MembershipStatus.SUSPENDED })).toBe(true);
    expect(membershipCanVeto({ status: MembershipStatus.REVOKED })).toBe(false);
  });

  it('a REVOKED row in an archived, suspended or absent workspace does not refuse', () => {
    const locks = new WorkspaceLocks(
      ['open', 'arch', 'susp', 'gone'],
      [row('open'), row('arch', 'archived'), row('susp', 'suspended')],
    );
    expect(
      problemCode(() =>
        locks.requireMembershipsOpen([
          { workspaceId: 'open', status: MembershipStatus.ACTIVE },
          { workspaceId: 'arch', status: MembershipStatus.REVOKED },
          { workspaceId: 'susp', status: MembershipStatus.REVOKED },
          { workspaceId: 'gone', status: MembershipStatus.REVOKED },
        ]),
      ),
    ).toBe('ok');
  });

  it('an ACTIVE or SUSPENDED row in a locked workspace refuses with its lifecycle problem', () => {
    const locks = new WorkspaceLocks(
      ['susp', 'arch'],
      [row('susp', 'suspended'), row('arch', 'archived')],
    );
    expect(
      problemCode(() =>
        locks.requireMembershipsOpen([{ workspaceId: 'susp', status: MembershipStatus.ACTIVE }]),
      ),
    ).toBe('403 workspace_suspended');
    expect(
      problemCode(() =>
        locks.requireMembershipsOpen([{ workspaceId: 'arch', status: MembershipStatus.SUSPENDED }]),
      ),
    ).toBe('403 workspace_archived');
  });

  it('a tombstone whose workspace was not planned still restarts: the row is written either way', () => {
    const locks = new WorkspaceLocks(['open'], [row('open')]);
    expect(
      problemCode(() =>
        locks.requireMembershipsOpen([
          { workspaceId: 'open', status: MembershipStatus.ACTIVE },
          { workspaceId: 'late', status: MembershipStatus.REVOKED },
        ]),
      ),
    ).toBe('restart late');
  });
});
