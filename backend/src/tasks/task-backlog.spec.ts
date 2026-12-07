import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { TaskStatus, UserRole } from '@prisma/client';
import { TasksService } from './tasks.service';
import { CreateTaskDto } from './dto/create-task.dto';
import { QueryTasksDto } from './dto/query-tasks.dto';
import { UpdateTaskDto } from './dto/update-task.dto';
import { UpdateTaskStatusDto } from './dto/update-task-status.dto';
import { EXCLUDED_FROM_OPEN_WORK } from './open-work-statuses';

/**
 * BACKLOG is a real task status: create and patch accept it, list filters
 * can select it, and the overdue reminder query leaves it out. The five
 * statuses that already existed stay valid and stay in open work, except
 * COMPLETED and CANCELLED, which were already excluded.
 */

const user = { id: 'u1', email: 'a@x.co', role: UserRole.ADMIN } as any;

function makeService(
  opts: {
    taskFindUnique?: (args: any) => Promise<any>;
    taskFindMany?: (args: any) => Promise<any[]>;
    taskCreate?: (args: any) => Promise<any>;
    taskUpdate?: (args: any) => Promise<any>;
  } = {},
) {
  const tx = {
    project: { findUnique: jest.fn(async () => ({ id: 'p1' })) },
    user: { findUnique: jest.fn(async () => ({ id: 'u-assignee' })) },
    task: {
      findUnique: jest.fn(
        opts.taskFindUnique ??
          (async () => ({
            id: 't1',
            status: TaskStatus.PENDING,
            projectId: 'p1',
            createdById: 'u1',
            description: null,
          })),
      ),
      findMany: jest.fn(opts.taskFindMany ?? (async () => [])),
      count: jest.fn(async () => 0),
      create: jest.fn(opts.taskCreate ?? (async (a: any) => ({ id: 'new', ...a.data }))),
      update: jest.fn(opts.taskUpdate ?? (async (a: any) => ({ id: a.where.id, ...a.data }))),
    },
    taskDependency: { findMany: jest.fn(async () => []) },
  };
  const emit = jest.fn();
  const svc = new TasksService(
    {} as any,
    { runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)) } as any,
    {} as any,
    { get: (_k: string, d: any) => d } as any,
    { emit } as any,
    undefined,
    { log: jest.fn(async () => null) } as any,
  );
  return { svc, tx, emit };
}

describe('TaskStatus.BACKLOG validation', () => {
  it('accepts BACKLOG on create, patch, and the list filter', async () => {
    const create = plainToInstance(CreateTaskDto, {
      projectId: 'p1',
      title: 'Filed, do not start',
      status: 'BACKLOG',
    });
    const patch = plainToInstance(UpdateTaskDto, { status: 'BACKLOG' });
    const statusPatch = plainToInstance(UpdateTaskStatusDto, { status: 'BACKLOG' });
    const query = plainToInstance(QueryTasksDto, { status: 'BACKLOG' });

    expect(await validate(create)).toEqual([]);
    expect(await validate(patch)).toEqual([]);
    expect(await validate(statusPatch)).toEqual([]);
    expect(await validate(query)).toEqual([]);
  });

  it('still accepts the existing statuses and rejects an unknown one', async () => {
    for (const status of [
      'PENDING',
      'IN_PROGRESS',
      'WAITING_FOR_CLIENT',
      'COMPLETED',
      'CANCELLED',
    ]) {
      const dto = plainToInstance(UpdateTaskStatusDto, { status });
      expect(await validate(dto)).toEqual([]);
    }
    const bogus = plainToInstance(UpdateTaskStatusDto, { status: 'ACTIVE' });
    expect(await validate(bogus)).not.toEqual([]);
  });
});

describe('TasksService BACKLOG create, patch, and list filter', () => {
  it('creates a task in BACKLOG', async () => {
    const { svc, tx } = makeService();
    await svc.create('ws1', user, {
      projectId: 'p1',
      title: 'Filed, do not start',
      status: TaskStatus.BACKLOG,
    } as any);

    expect(tx.task.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: TaskStatus.BACKLOG, title: 'Filed, do not start' }),
      }),
    );
  });

  it('patches a task to BACKLOG without marking it complete', async () => {
    const { svc, tx, emit } = makeService();
    await svc.update('ws1', user, 't1', { status: TaskStatus.BACKLOG } as any, UserRole.ADMIN);

    const data = (tx.task.update as jest.Mock).mock.calls[0][0].data;
    expect(data.status).toBe(TaskStatus.BACKLOG);
    expect(data.completedAt).toBeNull();
    expect(emit).toHaveBeenCalledWith(
      'task.status_changed',
      expect.objectContaining({ fromStatus: TaskStatus.PENDING, toStatus: TaskStatus.BACKLOG }),
    );
    expect(emit).not.toHaveBeenCalledWith('task.completed', expect.anything());
  });

  it('updateStatus to BACKLOG does not emit task.completed', async () => {
    const { svc, tx, emit } = makeService();
    await svc.updateStatus('ws1', user, 't1', TaskStatus.BACKLOG);
    expect((tx.task.update as jest.Mock).mock.calls[0][0].data).toEqual(
      expect.objectContaining({ status: TaskStatus.BACKLOG, completedAt: null }),
    );
    expect(emit).not.toHaveBeenCalledWith('task.completed', expect.anything());
  });

  it('still patches an existing status to PENDING', async () => {
    const { svc, tx, emit } = makeService({
      taskFindUnique: async () => ({
        id: 't1',
        status: TaskStatus.IN_PROGRESS,
        projectId: 'p1',
        createdById: 'u1',
        description: null,
      }),
    });
    await svc.updateStatus('ws1', user, 't1', TaskStatus.PENDING);
    expect((tx.task.update as jest.Mock).mock.calls[0][0].data.status).toBe(TaskStatus.PENDING);
    expect(emit).toHaveBeenCalledWith(
      'task.status_changed',
      expect.objectContaining({ toStatus: TaskStatus.PENDING }),
    );
    expect(emit).not.toHaveBeenCalledWith('task.completed', expect.anything());
  });

  it('filters the task list by BACKLOG and leaves an unfiltered list unscoped', async () => {
    const { svc, tx } = makeService();
    await svc.findAll('ws1', user, { status: TaskStatus.BACKLOG });
    await svc.findAll('ws1', user, { status: TaskStatus.PENDING });
    await svc.findAll('ws1', user, {});

    const findMany = tx.task.findMany as jest.Mock;
    const whereFor = (index: number) => findMany.mock.calls[index][0].where;
    for (const where of [whereFor(0), whereFor(1), whereFor(2)]) {
      expect(where.AND).toEqual(
        expect.arrayContaining([{ workspaceId: 'ws1' }, { project: { workspaceId: 'ws1' } }]),
      );
    }
    expect(whereFor(0).AND).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: TaskStatus.BACKLOG })]),
    );
    expect(whereFor(1).AND).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: TaskStatus.PENDING })]),
    );
    expect(whereFor(2).AND.some((clause: any) => clause.status !== undefined)).toBe(false);
  });
});

describe('open-work defaults exclude BACKLOG', () => {
  it('lists the terminal statuses plus BACKLOG, and not the open statuses', () => {
    expect(EXCLUDED_FROM_OPEN_WORK).toEqual([
      TaskStatus.COMPLETED,
      TaskStatus.CANCELLED,
      TaskStatus.BACKLOG,
    ]);
    expect(EXCLUDED_FROM_OPEN_WORK).not.toContain(TaskStatus.PENDING);
    expect(EXCLUDED_FROM_OPEN_WORK).not.toContain(TaskStatus.IN_PROGRESS);
    expect(EXCLUDED_FROM_OPEN_WORK).not.toContain(TaskStatus.WAITING_FOR_CLIENT);
  });

  it('overdue reminders skip BACKLOG and still skip completed and cancelled work', async () => {
    const { svc, tx } = makeService();
    await svc.getOverdueTasks('ws1', user);
    expect((tx.task.findMany as jest.Mock).mock.calls[0][0].where.status).toEqual({
      notIn: EXCLUDED_FROM_OPEN_WORK,
    });
  });
});
