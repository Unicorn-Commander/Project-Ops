import { ConflictException } from '@nestjs/common';
import { MembershipStatus, Prisma } from '@prisma/client';
import {
  WORKSPACE_CREATE_RACES,
  WorkspaceLockSetChanged,
  WorkspaceLocks,
  isCreateRace,
  membershipCanVeto,
  withWorkspaceLocks,
} from './workspace-lock-set';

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

describe('r2 MINOR-3: only the create race restarts', () => {
  const p2002 = (modelName: string, target: string[]) =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { modelName, target },
    });

  /** A transaction runner double: a fresh `tx` per attempt, counted. */
  const runner = () => {
    const calls = { n: 0 };
    const transaction = async <R>(fn: (tx: Prisma.TransactionClient) => Promise<R>) => {
      calls.n += 1;
      return fn({} as Prisma.TransactionClient);
    };
    return { calls, transaction };
  };

  it('recognizes exactly the workspace and membership create-race keys', () => {
    expect(isCreateRace(p2002('Workspace', ['id']), WORKSPACE_CREATE_RACES)).toBe(true);
    expect(isCreateRace(p2002('Workspace', ['slug']), WORKSPACE_CREATE_RACES)).toBe(true);
    expect(
      isCreateRace(p2002('Membership', ['workspaceId', 'userKey']), WORKSPACE_CREATE_RACES),
    ).toBe(true);
    expect(isCreateRace(p2002('Workspace', ['orgId']), WORKSPACE_CREATE_RACES)).toBe(false);
    expect(isCreateRace(p2002('User', ['email']), WORKSPACE_CREATE_RACES)).toBe(false);
    expect(isCreateRace(p2002('Contact', ['id']), WORKSPACE_CREATE_RACES)).toBe(false);
    // A bare code without the model and columns is not a recognized race.
    expect(isCreateRace({ code: 'P2002' }, WORKSPACE_CREATE_RACES)).toBe(false);
  });

  it('an unrelated P2002 thrown inside act propagates on the first attempt', async () => {
    const { calls, transaction } = runner();
    const unrelated = p2002('User', ['username']);
    await expect(
      withWorkspaceLocks({
        transaction,
        plan: async () => [],
        act: async () => {
          throw unrelated;
        },
      }),
    ).rejects.toBe(unrelated);
    expect(calls.n).toBe(1);
  });

  it('the create-race P2002 restarts in a new transaction', async () => {
    const { calls, transaction } = runner();
    const result = await withWorkspaceLocks({
      transaction,
      plan: async () => [],
      act: async () => {
        if (calls.n === 1) throw p2002('Workspace', ['slug']);
        return 'second attempt';
      },
    });
    expect(result).toBe('second attempt');
    expect(calls.n).toBe(2);
  });

  it('an operation may declare its own create race, which then restarts', async () => {
    const { calls, transaction } = runner();
    const result = await withWorkspaceLocks({
      transaction,
      plan: async () => [],
      act: async () => {
        if (calls.n === 1) throw p2002('User', ['email']);
        return 'found on restart';
      },
      createRaces: [{ model: Prisma.ModelName.User, fields: ['email'] }],
    });
    expect(result).toBe('found on restart');
    expect(calls.n).toBe(2);
  });

  it('a create race that never settles is refused with 409 after the bounded attempts', async () => {
    const { calls, transaction } = runner();
    await expect(
      withWorkspaceLocks({
        transaction,
        plan: async () => [],
        act: async () => {
          throw p2002('Membership', ['userKey', 'workspaceId']);
        },
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(calls.n).toBe(4);
  });
});
