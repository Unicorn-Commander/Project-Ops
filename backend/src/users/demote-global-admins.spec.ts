import { MembershipStatus, UserRole } from '@prisma/client';
import {
  DemotionPrisma,
  applyDemotion,
  buildRecord,
  parseRecord,
  planDemotion,
  runDemotion,
  undoDemotion,
} from './demote-global-admins';

/**
 * The one-time demotion step (scripts/demote-global-admins.ts): every global
 * ADMIN who is not a member of the operator workspace becomes STAFF; the
 * changed ids go to a record file; `--undo <file>` restores them. Dry run by
 * default; stdout carries counts only.
 */
const OP = 'ws-operator';

type URow = { id: string; keycloakId: string | null; role: UserRole };
type MRow = { userKey: string; workspaceId: string; status: MembershipStatus };

/** In-memory Prisma: exactly the query shapes the step issues. */
function memoryPrisma(users: URow[], memberships: MRow[]) {
  const prisma: DemotionPrisma & { users: URow[] } = {
    users,
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        users
          .filter((u) => u.role === where.role)
          .map((u) => ({ id: u.id, keycloakId: u.keycloakId })),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const u of users) {
          if (where.id.in.includes(u.id) && u.role === where.role) {
            u.role = data.role;
            count++;
          }
        }
        return { count };
      }),
    },
    membership: {
      findMany: jest.fn(async ({ where }: any) =>
        memberships
          .filter(
            (m) =>
              m.workspaceId === where.workspaceId &&
              where.userKey.in.includes(m.userKey) &&
              m.status !== where.status.not,
          )
          .map((m) => ({ userKey: m.userKey })),
      ),
    },
    // Interactive transaction: a throw inside rolls every row back.
    $transaction: jest.fn(async (fn: any) => {
      const snapshot = users.map((u) => ({ ...u }));
      try {
        return await fn(prisma);
      } catch (err) {
        users.forEach((u, i) => Object.assign(u, snapshot[i]));
        throw err;
      }
    }),
  };
  return prisma;
}

function fixture() {
  const users: URow[] = [
    // Operators: active and suspended memberships both count as operator.
    { id: 'u-op-active', keycloakId: 'kc-op-active', role: UserRole.ADMIN },
    { id: 'u-op-paused', keycloakId: 'kc-op-paused', role: UserRole.ADMIN },
    // A local (no keycloakId) operator keyed by id.
    { id: 'u-op-local', keycloakId: null, role: UserRole.ADMIN },
    // Customers: an org owner in their own workspace, one whose operator
    // membership was revoked, one with no membership at all.
    { id: 'u-owner-a', keycloakId: 'kc-owner-a', role: UserRole.ADMIN },
    { id: 'u-revoked', keycloakId: 'kc-revoked', role: UserRole.ADMIN },
    { id: 'u-orphan', keycloakId: null, role: UserRole.ADMIN },
    // Not ADMIN: never touched.
    { id: 'u-staff', keycloakId: 'kc-staff', role: UserRole.STAFF },
    { id: 'u-manager', keycloakId: 'kc-manager', role: UserRole.MANAGER },
  ];
  const memberships: MRow[] = [
    { userKey: 'kc-op-active', workspaceId: OP, status: MembershipStatus.ACTIVE },
    { userKey: 'kc-op-paused', workspaceId: OP, status: MembershipStatus.SUSPENDED },
    { userKey: 'u-op-local', workspaceId: OP, status: MembershipStatus.ACTIVE },
    { userKey: 'kc-owner-a', workspaceId: 'ws-a', status: MembershipStatus.ACTIVE },
    { userKey: 'kc-revoked', workspaceId: OP, status: MembershipStatus.REVOKED },
    { userKey: 'kc-revoked', workspaceId: 'ws-b', status: MembershipStatus.ACTIVE },
    { userKey: 'kc-staff', workspaceId: OP, status: MembershipStatus.ACTIVE },
  ];
  return memoryPrisma(users, memberships);
}

const roleOf = (prisma: ReturnType<typeof fixture>, id: string) =>
  prisma.users.find((u) => u.id === id)?.role;

function io() {
  const files = new Map<string, string>();
  const lines: string[] = [];
  /** Every side effect in order, so a test can pin what happened before what. */
  const events: string[] = [];
  return {
    files,
    lines,
    events,
    readFile: (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`no such file: ${p}`);
      return v;
    },
    fileExists: (p: string) => files.has(p),
    // Exclusive create, like open(2) with O_CREAT|O_EXCL.
    createRecord: (p: string, c: string) => {
      events.push('create');
      if (files.has(p)) throw new Error(`EEXIST: ${p}`);
      files.set(p, c);
    },
    // Rewrite of the file createRecord made; never creates one.
    finalizeRecord: (p: string, c: string) => {
      events.push('finalize');
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
      files.set(p, c);
    },
    log: (l: string) => void lines.push(l),
  };
}

/** Wrap a memory prisma's $transaction so its begin and end show in `events`. */
function traceTransaction(prisma: ReturnType<typeof fixture>, events: string[]) {
  const inner = prisma.$transaction as jest.Mock;
  prisma.$transaction = jest.fn(async (fn: any) => {
    events.push('tx-begin');
    try {
      return await inner(fn);
    } finally {
      events.push('tx-end');
    }
  });
}

describe('planDemotion', () => {
  it('demotes every global ADMIN without a non-REVOKED operator membership, nobody else', async () => {
    const plan = await planDemotion(fixture(), OP);
    expect(plan.adminCount).toBe(6);
    expect(plan.operatorCount).toBe(3);
    expect(plan.demoteIds.sort()).toEqual(['u-orphan', 'u-owner-a', 'u-revoked']);
  });

  it('is empty when there is no global ADMIN, without consulting memberships', async () => {
    const prisma = memoryPrisma([{ id: 'u', keycloakId: null, role: UserRole.STAFF }], []);
    const plan = await planDemotion(prisma, OP);
    expect(plan).toEqual({
      operatorWorkspaceId: OP,
      adminCount: 0,
      operatorCount: 0,
      demoteIds: [],
    });
    expect(prisma.membership.findMany).not.toHaveBeenCalled();
  });
});

describe('applyDemotion / undoDemotion', () => {
  it('apply writes STAFF for the planned ids only, in one transaction, and is idempotent', async () => {
    const prisma = fixture();
    const plan = await planDemotion(prisma, OP);
    expect((await applyDemotion(prisma, plan.demoteIds)).sort()).toEqual([
      'u-orphan',
      'u-owner-a',
      'u-revoked',
    ]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    for (const id of ['u-orphan', 'u-owner-a', 'u-revoked'])
      expect(roleOf(prisma, id)).toBe('STAFF');
    for (const id of ['u-op-active', 'u-op-paused', 'u-op-local']) {
      expect(roleOf(prisma, id)).toBe('ADMIN');
    }
    expect(roleOf(prisma, 'u-manager')).toBe('MANAGER');
    // A second plan finds nothing left to do.
    expect((await planDemotion(prisma, OP)).demoteIds).toEqual([]);
    expect(await applyDemotion(prisma, plan.demoteIds)).toEqual([]);
  });

  it('apply returns only the ids it changed when a row was demoted in between', async () => {
    const prisma = fixture();
    const plan = await planDemotion(prisma, OP);
    prisma.users.find((u) => u.id === 'u-revoked')!.role = UserRole.STAFF;
    expect((await applyDemotion(prisma, plan.demoteIds)).sort()).toEqual(['u-orphan', 'u-owner-a']);
  });

  it('undo restores ADMIN only for rows that are still STAFF', async () => {
    const prisma = fixture();
    const plan = await planDemotion(prisma, OP);
    await applyDemotion(prisma, plan.demoteIds);
    // One of them was promoted to MANAGER in-app since: left alone.
    prisma.users.find((u) => u.id === 'u-revoked')!.role = UserRole.MANAGER;
    expect(await undoDemotion(prisma, plan.demoteIds)).toBe(2);
    expect(roleOf(prisma, 'u-owner-a')).toBe('ADMIN');
    expect(roleOf(prisma, 'u-orphan')).toBe('ADMIN');
    expect(roleOf(prisma, 'u-revoked')).toBe('MANAGER');
    expect(await undoDemotion(prisma, [])).toBe(0);
  });
});

describe('runDemotion (the CLI flow)', () => {
  it('dry run changes nothing, writes the planned ids, prints counts only', async () => {
    const prisma = fixture();
    const { files, lines, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    const result = await runDemotion(prisma, {
      operatorWorkspaceId: OP,
      apply: false,
      outFile: '/tmp/plan.json',
      now: () => new Date('2026-11-17T00:00:00.000Z'),
      readFile,
      createRecord,
      finalizeRecord,
      fileExists,
      log,
    });
    expect(result).toMatchObject({
      mode: 'demote',
      applied: false,
      adminCount: 6,
      operatorCount: 3,
      candidateCount: 3,
      changedCount: 0,
    });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    const record = parseRecord(files.get('/tmp/plan.json')!);
    expect(record.applied).toBe(false);
    expect(record.ids.sort()).toEqual(['u-orphan', 'u-owner-a', 'u-revoked']);
    expect(record.generatedAt).toBe('2026-11-17T00:00:00.000Z');
    // Counts only: no id, no email, no name on stdout.
    for (const line of lines) {
      expect(line).not.toMatch(/u-owner-a|u-orphan|u-revoked|kc-|@/);
    }
    expect(lines.join('\n')).toMatch(/to demote to STAFF: 3/);
  });

  it('apply demotes and writes an applied record that undo restores', async () => {
    const prisma = fixture();
    const { files, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    const applied = await runDemotion(prisma, {
      operatorWorkspaceId: OP,
      apply: true,
      outFile: '/tmp/applied.json',
      readFile,
      createRecord,
      finalizeRecord,
      fileExists,
      log,
    });
    expect(applied).toMatchObject({ mode: 'demote', applied: true, changedCount: 3 });
    expect(parseRecord(files.get('/tmp/applied.json')!).applied).toBe(true);
    expect(roleOf(prisma, 'u-owner-a')).toBe('STAFF');

    // Undo is a dry run without --apply ...
    const preview = await runDemotion(prisma, {
      operatorWorkspaceId: OP,
      apply: false,
      undoFile: '/tmp/applied.json',
      outFile: '/tmp/unused.json',
      readFile,
      createRecord,
      finalizeRecord,
      fileExists,
      log,
    });
    expect(preview).toEqual({ mode: 'undo', applied: false, candidateCount: 3, changedCount: 0 });
    expect(roleOf(prisma, 'u-owner-a')).toBe('STAFF');
    expect(files.has('/tmp/unused.json')).toBe(false);

    // ... and restores with it.
    const restored = await runDemotion(prisma, {
      operatorWorkspaceId: OP,
      apply: true,
      undoFile: '/tmp/applied.json',
      outFile: '/tmp/unused.json',
      readFile,
      createRecord,
      finalizeRecord,
      fileExists,
      log,
    });
    expect(restored).toEqual({ mode: 'undo', applied: true, candidateCount: 3, changedCount: 3 });
    for (const id of ['u-orphan', 'u-owner-a', 'u-revoked'])
      expect(roleOf(prisma, id)).toBe('ADMIN');
  });

  it('records only what this run changed, so undo restores exactly that', async () => {
    const prisma = fixture();
    const { files, lines, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    // Between planning and this run, someone demoted u-revoked in-app.
    prisma.users.find((u) => u.id === 'u-revoked')!.role = UserRole.STAFF;
    const applied = await runDemotion(prisma, {
      operatorWorkspaceId: OP,
      apply: true,
      outFile: '/tmp/exact.json',
      readFile,
      fileExists,
      createRecord,
      finalizeRecord,
      log,
    });
    expect(applied).toMatchObject({ candidateCount: 2, changedCount: 2 });
    const record = parseRecord(files.get('/tmp/exact.json')!);
    expect(record.ids.sort()).toEqual(['u-orphan', 'u-owner-a']);
    expect(lines.join('\n')).toMatch(/demoted: 2; skipped \(no longer ADMIN\): 0/);

    // A plan made earlier than the in-app demotion still lists u-revoked;
    // apply writes and records only the two it changed.
    const prisma2 = fixture();
    const plan = await planDemotion(prisma2, OP);
    expect(plan.demoteIds).toContain('u-revoked');
    prisma2.users.find((u) => u.id === 'u-revoked')!.role = UserRole.STAFF;
    const changed = await applyDemotion(prisma2, plan.demoteIds);
    const rec = buildRecord(OP, true, changed);
    expect(rec.ids.sort()).toEqual(['u-orphan', 'u-owner-a']);
    files.set('/tmp/exact2.json', JSON.stringify(rec));
    await runDemotion(prisma2, {
      operatorWorkspaceId: OP,
      apply: true,
      undoFile: '/tmp/exact2.json',
      outFile: '/tmp/unused.json',
      readFile,
      fileExists,
      createRecord,
      finalizeRecord,
      log,
    });
    expect(roleOf(prisma2, 'u-owner-a')).toBe('ADMIN');
    expect(roleOf(prisma2, 'u-orphan')).toBe('ADMIN');
    // Not ours to restore: the in-app demotion stands.
    expect(roleOf(prisma2, 'u-revoked')).toBe('STAFF');
  });

  it('refuses an existing --out file before reading or writing the database', async () => {
    const prisma = fixture();
    const { files, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    files.set('/tmp/taken.json', "someone else's file");
    await expect(
      runDemotion(prisma, {
        operatorWorkspaceId: OP,
        apply: true,
        outFile: '/tmp/taken.json',
        readFile,
        fileExists,
        createRecord,
        finalizeRecord,
        log,
      }),
    ).rejects.toThrow(/already exists/);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(files.get('/tmp/taken.json')).toBe("someone else's file");
    expect(roleOf(prisma, 'u-owner-a')).toBe('ADMIN');
  });

  it('refuses to undo from a dry-run record, another workspace, or a malformed file', async () => {
    const prisma = fixture();
    const { files, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    await runDemotion(prisma, {
      operatorWorkspaceId: OP,
      apply: false,
      outFile: '/tmp/dry.json',
      readFile,
      createRecord,
      finalizeRecord,
      fileExists,
      log,
    });
    const undo = (undoFile: string, operatorWorkspaceId = OP) =>
      runDemotion(prisma, {
        operatorWorkspaceId,
        apply: true,
        undoFile,
        outFile: '/tmp/x.json',
        readFile,
        createRecord,
        finalizeRecord,
        fileExists,
        log,
      });
    await expect(undo('/tmp/dry.json')).rejects.toThrow(/dry run or an unfinished apply/);

    files.set(
      '/tmp/other.json',
      JSON.stringify({ ...parseRecord(files.get('/tmp/dry.json')!), applied: true }),
    );
    await expect(undo('/tmp/other.json', 'ws-elsewhere')).rejects.toThrow(
      /different operator workspace/,
    );

    files.set('/tmp/bad.json', '{not json');
    await expect(undo('/tmp/bad.json')).rejects.toThrow(/not valid JSON/);
    files.set('/tmp/wrong.json', JSON.stringify({ kind: 'something-else', version: 1, ids: [] }));
    await expect(undo('/tmp/wrong.json')).rejects.toThrow(/not a demote-global-admins/);
    files.set(
      '/tmp/ids.json',
      JSON.stringify({
        kind: 'demote-global-admins',
        version: 1,
        ids: [1],
        applied: true,
        operatorWorkspaceId: OP,
      }),
    );
    await expect(undo('/tmp/ids.json')).rejects.toThrow(/ids must be/);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('creates the record before the transaction and writes the changed ids inside it', async () => {
    const prisma = fixture();
    const { files, events, readFile, fileExists, createRecord, finalizeRecord, log } = io();
    traceTransaction(prisma, events);
    const seen: string[] = [];
    await runDemotion(prisma, {
      operatorWorkspaceId: OP,
      apply: true,
      outFile: '/tmp/ordered.json',
      readFile,
      fileExists,
      createRecord: (p, c) => {
        createRecord(p, c);
        seen.push(c);
      },
      finalizeRecord,
      log,
    });
    expect(events).toEqual(['create', 'tx-begin', 'finalize', 'tx-end']);
    // Before the transaction: the planned ids, not yet applied.
    const planned = parseRecord(seen[0]);
    expect(planned.applied).toBe(false);
    expect(planned.ids.sort()).toEqual(['u-orphan', 'u-owner-a', 'u-revoked']);
    // After: the ids this run changed, applied.
    const final = parseRecord(files.get('/tmp/ordered.json')!);
    expect(final.applied).toBe(true);
    expect(final.ids.sort()).toEqual(['u-orphan', 'u-owner-a', 'u-revoked']);
  });

  it('an EEXIST on the record file changes nothing', async () => {
    const prisma = fixture();
    const { files, events, readFile, createRecord, finalizeRecord, log } = io();
    traceTransaction(prisma, events);
    // The path was free at the pre-check and taken by the time of the create.
    files.set('/tmp/raced.json', 'someone else');
    await expect(
      runDemotion(prisma, {
        operatorWorkspaceId: OP,
        apply: true,
        outFile: '/tmp/raced.json',
        readFile,
        fileExists: () => false,
        createRecord,
        finalizeRecord,
        log,
      }),
    ).rejects.toThrow(/EEXIST/);
    expect(events).toEqual(['create']);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    for (const id of ['u-orphan', 'u-owner-a', 'u-revoked'])
      expect(roleOf(prisma, id)).toBe('ADMIN');
    expect(files.get('/tmp/raced.json')).toBe('someone else');
  });

  it('a record that cannot be finalized rolls the demotions back', async () => {
    const prisma = fixture();
    const { files, events, readFile, fileExists, createRecord, log } = io();
    traceTransaction(prisma, events);
    await expect(
      runDemotion(prisma, {
        operatorWorkspaceId: OP,
        apply: true,
        outFile: '/tmp/disk-full.json',
        readFile,
        fileExists,
        createRecord,
        finalizeRecord: () => {
          events.push('finalize');
          throw new Error('ENOSPC');
        },
        log,
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(events).toEqual(['create', 'tx-begin', 'finalize', 'tx-end']);
    // The updates ran inside the transaction and were rolled back with it.
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(3);
    for (const id of ['u-orphan', 'u-owner-a', 'u-revoked'])
      expect(roleOf(prisma, id)).toBe('ADMIN');
    // What is on disk is the planned record, which undo refuses.
    const left = parseRecord(files.get('/tmp/disk-full.json')!);
    expect(left.applied).toBe(false);
    await expect(
      runDemotion(prisma, {
        operatorWorkspaceId: OP,
        apply: true,
        undoFile: '/tmp/disk-full.json',
        outFile: '/tmp/unused.json',
        readFile,
        fileExists,
        createRecord,
        finalizeRecord: () => undefined,
        log,
      }),
    ).rejects.toThrow(/unfinished apply/);
  });
});
