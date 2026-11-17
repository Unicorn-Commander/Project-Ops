import { BadRequestException } from '@nestjs/common';
import { MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';
import { InteractiveTransactionClient, countUsableOwners, guardLastOwner } from './last-owner';

/**
 * The shared last-owner rule under CONCURRENCY. `guardLastOwner` is the one
 * path for every write that can take a usable owner out of play, whichever
 * surface it comes from: the users surface deactivates owner A while the
 * members surface pauses owner B. Without the row lock both count two owners
 * and both write, leaving nobody who can sign in. With it, the second
 * transaction waits for the first to commit and re-counts.
 */
const WS = 'ws-1';

type URow = { id: string; keycloakId: string | null; isActive: boolean };
type MRow = { userKey: string; workspaceId: string; role: WorkspaceRole; status: MembershipStatus };

/**
 * An in-memory database with ONE row lock per workspace, held from
 * `$queryRaw ... FOR UPDATE` until the transaction ends. `locking: false`
 * models the old code paths that checked outside the transaction.
 */
function memoryDb(users: URow[], memberships: MRow[], locking = true) {
  let lockTail: Promise<void> = Promise.resolve();
  const usersBehind = (where: any): URow[] => {
    const keys: string[] = where.AND[1].OR[0].keycloakId.in;
    return users.filter(
      (u) =>
        u.isActive === where.AND[0].isActive &&
        ((u.keycloakId !== null && keys.includes(u.keycloakId)) ||
          (u.keycloakId === null && keys.includes(u.id))),
    );
  };
  const client = {
    membership: {
      findMany: jest.fn(async ({ where }: any) =>
        memberships
          .filter(
            (m) =>
              m.workspaceId === where.workspaceId &&
              m.role === where.role &&
              m.status === where.status,
          )
          .map((m) => ({ userKey: m.userKey })),
      ),
      findUnique: jest.fn(async ({ where }: any) => {
        const { userKey, workspaceId } = where.userKey_workspaceId;
        return (
          memberships.find((m) => m.userKey === userKey && m.workspaceId === workspaceId) ?? null
        );
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const { userKey, workspaceId } = where.userKey_workspaceId;
        const row = memberships.find(
          (m) => m.userKey === userKey && m.workspaceId === workspaceId,
        )!;
        Object.assign(row, data);
        return row;
      }),
    },
    user: {
      count: jest.fn(async ({ where }: any) => usersBehind(where).length),
      update: jest.fn(async ({ where, data }: any) => {
        const row = users.find((u) => u.id === where.id)!;
        Object.assign(row, data);
        return row;
      }),
    },
  };
  const db = {
    client,
    $transaction: jest.fn(async <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const tx = {
        ...client,
        $queryRaw: jest.fn(async () => {
          if (!locking) return [];
          // FOR UPDATE: queue behind every earlier holder, then hold until commit.
          const ahead = lockTail;
          lockTail = ahead.then(() => held);
          await ahead;
          return [];
        }),
      } as unknown as Prisma.TransactionClient;
      try {
        return await fn(tx);
      } finally {
        release();
      }
    }),
  };
  return db;
}

function twoOwners() {
  const users: URow[] = [
    { id: 'ua', keycloakId: 'kc-a', isActive: true },
    { id: 'ub', keycloakId: 'kc-b', isActive: true },
  ];
  const memberships: MRow[] = [
    {
      userKey: 'kc-a',
      workspaceId: WS,
      role: WorkspaceRole.OWNER,
      status: MembershipStatus.ACTIVE,
    },
    {
      userKey: 'kc-b',
      workspaceId: WS,
      role: WorkspaceRole.OWNER,
      status: MembershipStatus.ACTIVE,
    },
  ];
  return { users, memberships };
}

/** The users surface deactivating owner A. */
const deactivateA = (db: ReturnType<typeof memoryDb>) =>
  guardLastOwner(db as unknown as InteractiveTransactionClient, WS, 'kc-a', 'deactivate', (tx) =>
    tx.user.update({ where: { id: 'ua' }, data: { isActive: false } }),
  );

/** The members surface pausing owner B. */
const pauseB = (db: ReturnType<typeof memoryDb>) =>
  guardLastOwner(db as unknown as InteractiveTransactionClient, WS, 'kc-b', 'pause', (tx) =>
    tx.membership.update({
      where: { userKey_workspaceId: { userKey: 'kc-b', workspaceId: WS } },
      data: { status: MembershipStatus.SUSPENDED },
    }),
  );

describe('guardLastOwner', () => {
  it('deactivate A and pause B at the same time: exactly one goes through, one usable owner remains', async () => {
    const { users, memberships } = twoOwners();
    const db = memoryDb(users, memberships);
    const outcomes = await Promise.allSettled([deactivateA(db), pauseB(db)]);
    const refused = outcomes.filter((o) => o.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(BadRequestException);
    // Both transactions counted; the one that waited did so after the other committed.
    expect(db.client.user.count).toHaveBeenCalledTimes(2);
    expect(await countUsableOwners(db.client as any, WS)).toBe(1);
  });

  it('the same interleaving in the other order: still exactly one', async () => {
    const { users, memberships } = twoOwners();
    const db = memoryDb(users, memberships);
    const outcomes = await Promise.allSettled([pauseB(db), deactivateA(db)]);
    expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(1);
    expect(await countUsableOwners(db.client as any, WS)).toBe(1);
  });

  it('without the row lock both would pass the count and orphan the workspace (the bug)', async () => {
    const { users, memberships } = twoOwners();
    const db = memoryDb(users, memberships, false);
    const outcomes = await Promise.allSettled([deactivateA(db), pauseB(db)]);
    expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(0);
    expect(await countUsableOwners(db.client as any, WS)).toBe(0);
  });

  it('passes a target who is not an active owner straight through, still inside the transaction', async () => {
    const { users, memberships } = twoOwners();
    memberships[1].role = WorkspaceRole.MEMBER;
    const db = memoryDb(users, memberships);
    await expect(pauseB(db)).resolves.toMatchObject({ status: MembershipStatus.SUSPENDED });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.client.user.count).not.toHaveBeenCalled();
  });

  it('refuses the sole usable owner before the write runs', async () => {
    const { users, memberships } = twoOwners();
    users[1].isActive = false; // B's row is inactive, so A is the last usable owner
    const db = memoryDb(users, memberships);
    await expect(deactivateA(db)).rejects.toThrow(/Cannot deactivate the last owner/);
    expect(db.client.user.update).not.toHaveBeenCalled();
    expect(users[0].isActive).toBe(true);
  });
});
