import { NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { TimerService } from './timer.service';

function makeService(fakes: {
  projectFindFirst?: (args: any) => any;
  taskFindFirst?: (args: any) => any;
}) {
  const created: any[] = [];
  const prisma = {
    $executeRaw: async () => 1,
    timeEntry: {
      findFirst: async () => null,
      create: async ({ data }: any) => {
        created.push(data);
        return { id: 'new', ...data, project: { id: data.projectId }, task: null };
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
    resolveBillablePolicy: async (_tx: any, projectId: any, _taskId: any) => ({
      projectId: projectId ?? 'p1',
      billable: true,
    }),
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
  const events = { emit: () => true };
  const config = { get: (k: string, d?: string) => d };
  // Tenancy: services wrap bodies in workspaceContext.runForUser(user, fn,
  // wsId). The fake invokes fn with the fake prisma standing in for the tx, so
  // the wrapped logic runs against the same fakes as before.
  const workspaceContext = {
    runForUser: async (_user: any, fn: (tx: any) => any) => fn(prisma),
  };
  const svc = new TimerService(
    prisma as any,
    financials as any,
    audit as any,
    events as any,
    config as any,
    workspaceContext as any,
  );
  return { svc, created };
}

const staff = { id: 'u1', role: UserRole.STAFF, email: 's@x.co' } as any;

// PO-TIMER-1: the startTimer CREATE path must reject a foreign/missing body
// projectId or taskId before the write, with the identical 404 and no row
// written. The lookups must be workspace-scoped.
describe('PO-TIMER-1 TimerService.startTimer refuses foreign parent ids', () => {
  it('404s and writes nothing when the body projectId is foreign', async () => {
    const { svc, created } = makeService({ projectFindFirst: () => null });
    await expect(
      svc.startTimer('ws', staff, { projectId: 'p-foreign', description: 'x' } as any),
    ).rejects.toThrow(NotFoundException);
    expect(created).toHaveLength(0);
  });

  it('404s and writes nothing when the body taskId is foreign', async () => {
    const { svc, created } = makeService({
      projectFindFirst: () => ({ id: 'p1' }),
      taskFindFirst: () => null,
    });
    await expect(
      svc.startTimer('ws', staff, { projectId: 'p1', taskId: 't-foreign' } as any),
    ).rejects.toThrow(NotFoundException);
    expect(created).toHaveLength(0);
  });

  it('the project and task lookup wheres include workspaceId', async () => {
    const projectFindFirst = jest.fn(async () => ({ id: 'p1' }));
    const taskFindFirst = jest.fn(async () => ({ id: 't1' }));
    const { svc } = makeService({ projectFindFirst, taskFindFirst });
    await svc.startTimer('ws', staff, { projectId: 'p1', taskId: 't1' } as any);
    expect(projectFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: 'ws' }) }),
    );
    expect(taskFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: 'ws' }) }),
    );
  });

  it('starts when both parent ids are in this workspace', async () => {
    const { svc, created } = makeService({
      projectFindFirst: () => ({ id: 'p1' }),
      taskFindFirst: () => ({ id: 't1' }),
    });
    await svc.startTimer('ws', staff, { projectId: 'p1', taskId: 't1' } as any);
    expect(created).toHaveLength(1);
  });
});

// PO-TWICE-F2: two concurrent starts for one user must leave ONE running timer.
// The fake tx models pg_advisory_xact_lock: the lock is taken on $executeRaw and
// held until the tx callback finishes; rows written by a tx are visible to the
// next one only after it commits.
describe('PO-TWICE-F2 TimerService.startTimer serializes per user', () => {
  function makeConcurrent(startStopsRunning: boolean) {
    const rows: any[] = [];
    let holder: Promise<void> = Promise.resolve();
    const runForUser = async (_u: any, fn: (tx: any) => any) => {
      let release!: () => void;
      const mine = new Promise<void>((r) => (release = r));
      let locked = false;
      const tx = {
        $executeRaw: async () => {
          const prev = holder;
          holder = mine;
          await prev;
          locked = true;
          return 1;
        },
        project: { findFirst: async () => ({ id: 'p1' }) },
        task: { findFirst: async () => ({ id: 't1' }) },
        timeEntry: {
          findFirst: async () => {
            const snapshot = rows.find((r) => r.endedAt === null) ?? null;
            await new Promise((r) => setTimeout(r, 5)); // widen the race window
            return snapshot ? { ...snapshot } : null;
          },
          update: async ({ where, data }: any) => {
            const row = rows.find((r) => r.id === where.id);
            Object.assign(row, data);
            return row;
          },
          create: async ({ data }: any) => {
            const row = { id: `e${rows.length + 1}`, ...data, project: null, task: null };
            rows.push(row);
            return row;
          },
        },
      };
      try {
        return await fn(tx);
      } finally {
        if (!locked) holder = Promise.resolve();
        release();
      }
    };
    const financials = {
      resolveBillablePolicy: async () => ({ projectId: 'p1', billable: true }),
      compute: async () => ({ durationSeconds: 1, currency: 'USD' }),
    };
    const svc = new TimerService(
      {} as any,
      financials as any,
      { log: async () => null } as any,
      { emit: () => true } as any,
      { get: (_k: string, d?: string) => (startStopsRunning ? d : 'false') } as any,
      { runForUser } as any,
    );
    return { svc, rows };
  }

  it('two concurrent starts leave exactly one running timer (stop-running mode)', async () => {
    const { svc, rows } = makeConcurrent(true);
    await Promise.all([
      svc.startTimer('ws', staff, { projectId: 'p1' } as any),
      svc.startTimer('ws', staff, { projectId: 'p1' } as any),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.endedAt === null)).toHaveLength(1);
  });

  it('rejects the second concurrent start when stop-running is off', async () => {
    const { svc, rows } = makeConcurrent(false);
    const out = await Promise.allSettled([
      svc.startTimer('ws', staff, { projectId: 'p1' } as any),
      svc.startTimer('ws', staff, { projectId: 'p1' } as any),
    ]);
    expect(out.filter((o) => o.status === 'rejected')).toHaveLength(1);
    expect(rows.filter((r) => r.endedAt === null)).toHaveLength(1);
  });
});

describe('PO-TWICE-F2 r2: unique index violation maps to the clean reject', () => {
  it('turns a P2002 on insert into the same BadRequest as a running timer', async () => {
    const tx = {
      $executeRaw: async () => 1,
      project: { findFirst: async () => ({ id: 'p1' }) },
      task: { findFirst: async () => ({ id: 't1' }) },
      timeEntry: {
        findFirst: async () => null,
        create: async () => {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        },
      },
    };
    const svc = new TimerService(
      {} as any,
      { resolveBillablePolicy: async () => ({ projectId: 'p1', billable: true }) } as any,
      { log: async () => null } as any,
      { emit: () => true } as any,
      { get: (_k: string, d?: string) => d } as any,
      { runForUser: async (_u: any, fn: any) => fn(tx) } as any,
    );
    await expect(
      svc.startTimer(
        'ws',
        { id: 'u1', email: 'a@example.com', role: UserRole.STAFF } as any,
        {
          projectId: 'p1',
        } as any,
      ),
    ).rejects.toThrow(/already running/);
  });
});
