import { ForbiddenException, BadRequestException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { TimeEntryService } from './time-entry.service';

function makeService(fakes: {
  entryFindFirst?: (args: any) => any;
  projectFindFirst?: (args: any) => any;
  taskFindFirst?: (args: any) => any;
  config?: Record<string, string>;
  deletedIds?: string[];
}) {
  const deletedIds = fakes.deletedIds ?? [];
  const updatedIds: string[] = [];
  const created: any[] = [];
  const prisma = {
    timeEntry: {
      findFirst: async (args: any) => fakes.entryFindFirst?.(args) ?? null,
      create: async ({ data }: any) => {
        created.push(data);
        return { id: 'new', ...data };
      },
      update: async ({ where, data }: any) => {
        updatedIds.push(where.id);
        return { id: 'e1', ...data };
      },
      delete: async ({ where }: any) => {
        deletedIds.push(where.id);
        return { id: where.id };
      },
    },
    project: {
      findFirst: async (args: any) =>
        fakes.projectFindFirst ? fakes.projectFindFirst(args) : { id: 'p1' },
    },
    task: {
      findFirst: async (args: any) =>
        fakes.taskFindFirst ? fakes.taskFindFirst(args) : { id: 't1' },
    },
  };
  const financials = {
    resolveBillablePolicy: async () => ({ projectId: 'p1', billable: true }),
    compute: async () => ({
      durationSeconds: 3600,
      roundingAppliedSeconds: 3600,
      billRateApplied: null,
      costRateApplied: null,
      currency: 'USD',
      billableAmount: null,
    }),
  };
  const audit = { log: async () => null };
  const events = { emit: jest.fn(() => true) };
  const config = { get: (k: string, d?: string) => fakes.config?.[k] ?? d };
  // Tenancy: services now wrap bodies in workspaceContext.runForUser(user, fn,
  // wsId). The fake invokes fn with the fake prisma standing in for the tx, so
  // the wrapped logic runs against the same fakes as before.
  const workspaceContext = {
    runForUser: async (_user: any, fn: (tx: any) => any) => fn(prisma),
  };
  const svc = new TimeEntryService(
    prisma as any,
    financials as any,
    audit as any,
    events as any,
    config as any,
    workspaceContext as any,
  );
  return { svc, events, deletedIds, updatedIds, created };
}

const admin = { id: 'u1', role: UserRole.ADMIN, email: 'a@x.co' } as any;
const staff = { id: 'u1', role: UserRole.STAFF, email: 's@x.co' } as any;
const client = { id: 'u1', role: UserRole.CLIENT, email: 'c@x.co' } as any;

describe('TimeEntryService immutability + access', () => {
  it('refuses to edit a billed entry', async () => {
    const { svc } = makeService({
      entryFindFirst: () => ({
        id: 'e1',
        userId: 'u1',
        workspaceId: 'ws',
        billed: true,
        lockedAt: null,
        approvalStatus: 'DRAFT',
      }),
    });
    await expect(svc.update('ws', admin, 'e1', { description: 'x' })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('refuses to edit a locked entry', async () => {
    const { svc } = makeService({
      entryFindFirst: () => ({
        id: 'e1',
        userId: 'u1',
        workspaceId: 'ws',
        billed: false,
        lockedAt: new Date(),
        approvalStatus: 'APPROVED',
      }),
    });
    await expect(svc.update('ws', admin, 'e1', { description: 'x' })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it("refuses when a non-elevated user edits someone else's entry", async () => {
    const { svc } = makeService({
      entryFindFirst: () => ({
        id: 'e1',
        userId: 'someone-else',
        workspaceId: 'ws',
        billed: false,
        lockedAt: null,
        approvalStatus: 'DRAFT',
      }),
    });
    await expect(svc.update('ws', staff, 'e1', { description: 'x' })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('blocks CLIENT from logging time', async () => {
    const { svc } = makeService({});
    await expect(
      svc.logTime('ws', client, { projectId: 'p1', durationMinutes: 30 }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('stores MANUAL even when the client body claims another source (PO-MA-3)', async () => {
    const { svc, created } = makeService({});
    // The wire shape is whatever the client sent: the global whitelist pipe
    // already 400s an undeclared source, and a caller that bypasses the pipe
    // is still ignored — logTime is the REST manual path, so the stored
    // source is always MANUAL.
    await svc.logTime('ws', staff, {
      projectId: 'p1',
      durationMinutes: 30,
      source: 'timer-import',
    } as any);
    expect(created).toHaveLength(1);
    expect(created[0].source).toBe('MANUAL');
  });

  it('rejects an overlapping manual entry when overlaps are not allowed', async () => {
    const { svc } = makeService({
      config: { ALLOW_OVERLAPPING_ENTRIES: 'false' },
      entryFindFirst: () => ({ id: 'existing' }), // overlap probe finds a hit
      projectFindFirst: () => ({ id: 'p1' }),
    });
    await expect(
      svc.logTime('ws', staff, { projectId: 'p1', durationMinutes: 60 }),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('TimeEntryService.remove — DRAFT/unlocked/unbilled only', () => {
  const draftEntry = {
    id: 'e1',
    userId: 'u1',
    workspaceId: 'ws',
    projectId: 'p1',
    billed: false,
    lockedAt: null,
    approvalStatus: 'DRAFT' as const,
  };

  it('deletes a DRAFT unlocked unbilled entry owned by the caller', async () => {
    const { svc, events, deletedIds } = makeService({
      entryFindFirst: () => ({ ...draftEntry }),
    });
    const out = await svc.remove('ws', staff, 'e1');
    expect(out).toEqual({ message: 'Time entry deleted' });
    expect(deletedIds).toEqual(['e1']);
    expect(events.emit).toHaveBeenCalledWith('timeEntry.deleted', {
      workspaceId: 'ws',
      projectId: 'p1',
      userId: 'u1',
      id: 'e1',
    });
  });

  it("allows ADMIN/MANAGER to delete another user's DRAFT entry", async () => {
    const { svc, deletedIds } = makeService({
      entryFindFirst: () => ({ ...draftEntry, userId: 'someone-else' }),
    });
    await expect(svc.remove('ws', admin, 'e1')).resolves.toEqual({
      message: 'Time entry deleted',
    });
    expect(deletedIds).toEqual(['e1']);
  });

  it('refuses to delete a billed entry', async () => {
    const { svc, deletedIds } = makeService({
      entryFindFirst: () => ({ ...draftEntry, billed: true }),
    });
    await expect(svc.remove('ws', admin, 'e1')).rejects.toThrow(ForbiddenException);
    expect(deletedIds).toEqual([]);
  });

  it('refuses to delete a locked entry', async () => {
    const { svc, deletedIds } = makeService({
      entryFindFirst: () => ({
        ...draftEntry,
        lockedAt: new Date(),
        approvalStatus: 'APPROVED',
      }),
    });
    await expect(svc.remove('ws', admin, 'e1')).rejects.toThrow(ForbiddenException);
    expect(deletedIds).toEqual([]);
  });

  it('refuses to delete a non-DRAFT (SUBMITTED) entry', async () => {
    const { svc, deletedIds } = makeService({
      entryFindFirst: () => ({ ...draftEntry, approvalStatus: 'SUBMITTED' }),
    });
    await expect(svc.remove('ws', staff, 'e1')).rejects.toThrow(ForbiddenException);
    expect(deletedIds).toEqual([]);
  });

  it("refuses when a non-elevated user deletes someone else's entry", async () => {
    const { svc, deletedIds } = makeService({
      entryFindFirst: () => ({ ...draftEntry, userId: 'someone-else' }),
    });
    await expect(svc.remove('ws', staff, 'e1')).rejects.toThrow(ForbiddenException);
    expect(deletedIds).toEqual([]);
  });

  it('blocks CLIENT from deleting time entries', async () => {
    const { svc, deletedIds } = makeService({
      entryFindFirst: () => ({ ...draftEntry }),
    });
    await expect(svc.remove('ws', client, 'e1')).rejects.toThrow(ForbiddenException);
    expect(deletedIds).toEqual([]);
  });
});

describe('PO-IDOR-A TimeEntryService.update foreign taskId', () => {
  const draft = () => ({
    id: 'e1',
    userId: 'u1',
    workspaceId: 'ws',
    projectId: 'p1',
    taskId: null,
    billed: false,
    lockedAt: null,
    approvalStatus: 'DRAFT',
    startedAt: new Date('2026-06-17T10:00:00Z'),
    endedAt: null,
  });

  it('404s and writes nothing when the body taskId is foreign', async () => {
    const { svc, updatedIds } = makeService({
      entryFindFirst: () => draft(),
      taskFindFirst: () => null, // task not in this workspace
    });
    await expect(svc.update('ws', admin, 'e1', { taskId: 't-foreign' } as any)).rejects.toThrow(
      NotFoundException,
    );
    expect(updatedIds).toHaveLength(0);
  });

  it('connects the task when it is in this workspace', async () => {
    const { svc, updatedIds } = makeService({
      entryFindFirst: () => draft(),
      taskFindFirst: () => ({ id: 't1' }),
    });
    await svc.update('ws', admin, 'e1', { taskId: 't1' } as any);
    expect(updatedIds).toEqual(['e1']);
  });

  it('the update task lookup where includes workspaceId (PO-TEST-4)', async () => {
    const taskFindFirst = jest.fn(async () => ({ id: 't1' }));
    const { svc } = makeService({ entryFindFirst: () => draft(), taskFindFirst });
    await svc.update('ws', admin, 'e1', { taskId: 't1' } as any);
    expect(taskFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: 'ws' }) }),
    );
  });
});

// F2: the logTime CREATE path must reject a foreign/missing body projectId or
// taskId before the write, with the identical 404 and no row written.
// F4: the project lookup where must include workspaceId.
// PO-TEST-4: the fakes model Prisma for real — a where with NO workspaceId is
// the unguarded legacy shape, which finds the foreign row just like the
// pre-guard service did, so reverting the guard makes these tests fail.
describe('F2 TimeEntryService.logTime refuses foreign parent ids', () => {
  it('404s and writes nothing when the body projectId is foreign', async () => {
    const { svc, created } = makeService({
      // Unscoped where ({ id }) hits the foreign row; the workspaceId-scoped
      // where must be what the service sends to 404.
      projectFindFirst: (args: any) => (args.where?.workspaceId ? null : { id: 'p-foreign' }),
    });
    await expect(
      svc.logTime('ws', admin, { projectId: 'p-foreign', durationMinutes: 30 } as any),
    ).rejects.toThrow(NotFoundException);
    expect(created).toHaveLength(0);
  });

  it('a missing projectId and a foreign projectId give the identical 404', async () => {
    const { svc } = makeService({
      // Unscoped where ({ id }) hits the foreign row; the workspaceId-scoped
      // where must be what the service sends to 404.
      projectFindFirst: (args: any) => (args.where?.workspaceId ? null : { id: 'p-foreign' }),
    });
    let foreign: any, missing: any;
    await svc
      .logTime('ws', admin, { projectId: 'p-foreign', durationMinutes: 30 } as any)
      .catch((e) => (foreign = e));
    await svc
      .logTime('ws', admin, { projectId: 'p-missing', durationMinutes: 30 } as any)
      .catch((e) => (missing = e));
    expect(foreign?.status).toBe(404);
    expect(missing?.status).toBe(foreign?.status);
  });

  it('404s and writes nothing when the body taskId is foreign', async () => {
    const { svc, created } = makeService({
      projectFindFirst: () => ({ id: 'p1' }),
      taskFindFirst: () => null,
    });
    await expect(
      svc.logTime('ws', admin, {
        projectId: 'p1',
        taskId: 't-foreign',
        durationMinutes: 30,
      } as any),
    ).rejects.toThrow(NotFoundException);
    expect(created).toHaveLength(0);
  });

  it('the project lookup where includes workspaceId (F4)', async () => {
    const projectFindFirst = jest.fn(async () => ({ id: 'p1' }));
    const { svc } = makeService({ projectFindFirst });
    await svc.logTime('ws', admin, { projectId: 'p1', durationMinutes: 30 } as any);
    expect(projectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: 'ws' }) }),
    );
  });

  // PO-TIME-2: with projectId omitted the project check must NOT run —
  // findFirst({ id: undefined, workspaceId }) matches any project in the
  // workspace — while the taskId check stays and still refuses foreign tasks.
  it('logs when projectId is omitted and the taskId is in this workspace', async () => {
    const { svc, created } = makeService({ taskFindFirst: () => ({ id: 't1' }) });
    await svc.logTime('ws', admin, { taskId: 't1', durationMinutes: 30 } as any);
    expect(created).toHaveLength(1);
  });

  it('404s when projectId is omitted and the taskId is foreign', async () => {
    const { svc, created } = makeService({ taskFindFirst: () => null });
    await expect(
      svc.logTime('ws', admin, { taskId: 't-foreign', durationMinutes: 30 } as any),
    ).rejects.toThrow(NotFoundException);
    expect(created).toHaveLength(0);
  });

  it('writes when both parent ids are in this workspace', async () => {
    const { svc, created } = makeService({
      projectFindFirst: () => ({ id: 'p1' }),
      taskFindFirst: () => ({ id: 't1' }),
    });
    await svc.logTime('ws', admin, { projectId: 'p1', taskId: 't1', durationMinutes: 30 } as any);
    expect(created).toHaveLength(1);
  });
});

describe('TimeEntryService.list billed filter (MONEY-A r2 F1)', () => {
  function listWith(billed: boolean) {
    const findMany = jest.fn(async () => []);
    const prisma = { timeEntry: { findMany, count: async () => 0 } };
    const svc = new TimeEntryService(
      prisma as any,
      {} as any,
      { log: async () => null } as any,
      { emit: jest.fn() } as any,
      { get: (_k: string, d?: string) => d } as any,
      { runForUser: async (_u: any, fn: any) => fn(prisma) } as any,
    );
    return svc
      .list('ws', admin, { billed } as any)
      .then(() => (findMany.mock.calls as any[])[0][0].where);
  }

  it('billed=false includes claimed entries as pending', async () => {
    const where = await listWith(false);
    expect(where.billed).toBeUndefined();
    expect(JSON.stringify(where.AND)).toContain('"billed":false');
    expect(JSON.stringify(where.AND)).toContain('claim:');
  });

  it('billed=true excludes claimed entries', async () => {
    const where = await listWith(true);
    expect(where.billed).toBeUndefined();
    expect(JSON.stringify(where.AND)).toContain('"NOT":{"invoiceRef":{"startsWith":"claim:"}}');
  });
});

describe('TimeEntryService.list organizationId (PO-CLIENT-PICK-1 r2 F1)', () => {
  const ORG = '550e8400-e29b-41d4-a716-446655440000';

  function listAs(role: UserRole, orgRow: any) {
    const findMany = jest.fn(async () => []);
    const count = jest.fn(async () => 0);
    const orgFindFirst = jest.fn(async () => orgRow);
    const prisma = {
      timeEntry: { findMany, count },
      organization: { findFirst: orgFindFirst },
    };
    const svc = new TimeEntryService(
      prisma as any,
      {} as any,
      { log: async () => null } as any,
      { emit: jest.fn() } as any,
      { get: (_k: string, d?: string) => d } as any,
      { runForUser: async (_u: any, fn: any) => fn(prisma) } as any,
    );
    return {
      svc,
      user: { id: 'u1', role, email: 'a@x.co' } as any,
      findMany,
      count,
      orgFindFirst,
    };
  }

  it('a CLIENT keeps the contact fence ANDed with the client filter', async () => {
    const { svc, user, findMany } = listAs(UserRole.CLIENT, { id: ORG });
    await svc.list('ws', user, { organizationId: ORG } as any);
    const where = (findMany.mock.calls[0] as any[])[0].where;
    // The pick is ANDed in, never assigned to `where.project` (which would drop
    // the fence). The fence must survive the client filter.
    expect(where.project).toBeUndefined();
    expect(where.AND).toContainEqual({
      workspaceId: 'ws',
      project: { OR: [{ contactId: 'u1' }, { contact: { userId: 'u1' } }] },
    });
    expect(where.AND).toContainEqual({ project: { organizationId: ORG } });
  });

  it('a CLIENT + organizationId + billed filter keeps fence, org and the billed clause', async () => {
    const { svc, user, findMany } = listAs(UserRole.CLIENT, { id: ORG });
    await svc.list('ws', user, { organizationId: ORG, billed: false } as any);
    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.project).toBeUndefined();
    expect(where.AND).toContainEqual({
      workspaceId: 'ws',
      project: { OR: [{ contactId: 'u1' }, { contact: { userId: 'u1' } }] },
    });
    expect(where.AND).toContainEqual({ project: { organizationId: ORG } });
    expect(JSON.stringify(where.AND)).toContain('"billed":false');
  });

  it('an ADMIN without a client filter retains workspace and relation fences', async () => {
    const { svc, user, findMany } = listAs(UserRole.ADMIN, { id: ORG });
    await svc.list('ws', user, {} as any);
    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.AND).toContainEqual({ workspaceId: 'ws' });
    expect(where.AND).toContainEqual({
      project: { workspaceId: 'ws' },
      OR: [{ taskId: null }, { task: { workspaceId: 'ws' } }],
    });
  });

  it('a foreign organizationId 404s before any entry row is read', async () => {
    const { svc, user, findMany, count } = listAs(UserRole.CLIENT, null);
    await expect(
      svc.list('ws', user, { organizationId: 'org-foreign' } as any),
    ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    expect(findMany).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });
});
