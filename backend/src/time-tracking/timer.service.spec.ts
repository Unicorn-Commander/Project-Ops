import { NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { TimerService } from './timer.service';

function makeService(fakes: {
  projectFindFirst?: (args: any) => any;
  taskFindFirst?: (args: any) => any;
}) {
  const created: any[] = [];
  const prisma = {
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
