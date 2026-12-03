import { BadRequestException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TasksService } from '../tasks/tasks.service';
import { TriageService } from './triage.service';

// PO-TRIAGE-CTX-7: a task made by approving a proposal fires task.created the
// way a normally created task does: exactly once, after commit, never inside
// the transaction. No feature flag: this is a bug fix, not decision behaviour.
describe('triage approval emits task.created (PO-TRIAGE-CTX-7)', () => {
  const user = { id: 'reviewer-1' } as any;

  function setup(opts: { commitFails?: boolean; lostClaim?: boolean; emitThrows?: boolean } = {}) {
    const events: string[] = [];
    const rows: Record<string, any> = {
      p1: {
        id: 'p1',
        status: 'PENDING_REVIEW',
        proposedProjectId: 'proj-1',
        proposedTitle: 'Do it',
        rawText: 'raw',
        proposedPriority: 'MEDIUM',
      },
      p2: {
        id: 'p2',
        status: 'PENDING_REVIEW',
        proposedProjectId: null,
        proposedTitle: 'Second',
        rawText: 'raw2',
        proposedPriority: 'LOW',
      },
    };
    const tx = {
      triageProposal: {
        findUnique: jest.fn(async ({ where }: any) => rows[where.id] ?? null),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (opts.lostClaim && where.status) return { count: 0 };
          rows[where.id] = { ...rows[where.id], ...data };
          return { count: 1 };
        }),
      },
    } as any;
    let insideTx = false;
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, cb: any) => {
        insideTx = true;
        try {
          const out = await cb(tx);
          events.push('commit');
          if (opts.commitFails) throw new Error('commit failed');
          return out;
        } finally {
          insideTx = false;
        }
      }),
    } as any;
    let n = 0;
    const tasks = {
      createInTx: jest.fn(async () => ({
        id: `task-${++n}`,
        projectId: 'proj-1',
        assignedToId: null,
      })),
      emitTaskCreated: jest.fn((..._a: any[]) => {
        events.push(`emit:${insideTx ? 'INSIDE' : 'after'}`);
        if (opts.emitThrows) throw new Error('listener blew up');
      }),
    };
    const service = new TriageService(
      { get: jest.fn() } as any,
      {} as any,
      workspaceContext,
      { createInTx: jest.fn(async () => ({ id: 'proj-new', projectNumber: 'P-00009' })) } as any,
      tasks as any,
    );
    return { service, tasks, events };
  }

  it('emits once, after the transaction committed, with the created task', async () => {
    const { service, tasks, events } = setup();
    await service.approve('ws-1', user, 'p1');
    expect(tasks.emitTaskCreated).toHaveBeenCalledTimes(1);
    expect(tasks.emitTaskCreated).toHaveBeenCalledWith(
      'ws-1',
      user,
      expect.objectContaining({ id: 'task-1' }),
    );
    expect(events).toEqual(['commit', 'emit:after']);
  });

  it('emits nothing when the transaction rolls back', async () => {
    const { service, tasks } = setup({ commitFails: true });
    await expect(service.approve('ws-1', user, 'p1')).rejects.toThrow('commit failed');
    expect(tasks.emitTaskCreated).not.toHaveBeenCalled();
  });

  it('emits nothing when the claim is lost (already ruled): no task, no event', async () => {
    const { service, tasks } = setup({ lostClaim: true });
    await expect(service.approve('ws-1', user, 'p1')).rejects.toBeInstanceOf(BadRequestException);
    expect(tasks.createInTx).not.toHaveBeenCalled();
    expect(tasks.emitTaskCreated).not.toHaveBeenCalled();
  });

  it('a throwing listener never undoes or fails the approval', async () => {
    const { service, tasks } = setup({ emitThrows: true });
    await expect(service.approve('ws-1', user, 'p1')).resolves.toMatchObject({ status: 'APPLIED' });
    expect(tasks.emitTaskCreated).toHaveBeenCalledTimes(1);
  });

  it('bulk approve emits once per approved proposal and none for a failed one', async () => {
    const { service, tasks } = setup();
    const out = await service.applyDecisions('ws-1', user, [
      { proposalId: 'p1', action: 'approve' as any },
      { proposalId: 'missing', action: 'approve' as any },
    ]);
    expect(out.map((r) => r.ok)).toEqual([true, false]);
    expect(tasks.emitTaskCreated).toHaveBeenCalledTimes(1);
  });

  it('createProjectFromUnassigned emits once per applied task, after commit', async () => {
    const { service, tasks, events } = setup();
    const res = await service.createProjectFromUnassigned('ws-1', user, ['p1', 'p2', 'nope'], {
      title: 'New',
      clientName: 'Acme',
    });
    expect(res.applied).toBe(2);
    expect(tasks.emitTaskCreated).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['commit', 'emit:after', 'emit:after']);
  });

  it('createProjectFromUnassigned rolled back emits nothing', async () => {
    const { service, tasks } = setup({ commitFails: true });
    await expect(
      service.createProjectFromUnassigned('ws-1', user, ['p1'], {
        title: 'New',
        clientName: 'Acme',
      }),
    ).rejects.toThrow('commit failed');
    expect(tasks.emitTaskCreated).not.toHaveBeenCalled();
  });
});

describe('TasksService.emitTaskCreated', () => {
  const task = { id: 't1', projectId: 'pr1', assignedToId: null as string | null };

  function svc() {
    const emit = jest.fn();
    const s: any = Object.create(TasksService.prototype);
    s.eventEmitter = { emit } as unknown as EventEmitter2;
    return { s: s as TasksService, emit };
  }

  it('emits task.created with the payload create() has always sent', () => {
    const { s, emit } = svc();
    s.emitTaskCreated('ws-1', { id: 'u1' }, task);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('task.created', {
      workspaceId: 'ws-1',
      taskId: 't1',
      projectId: 'pr1',
      actorId: 'u1',
      task,
    });
  });

  it('also emits task.assigned for a task created already assigned', () => {
    const { s, emit } = svc();
    s.emitTaskCreated('ws-1', { id: 'u1' }, { ...task, assignedToId: 'u2' });
    expect(emit.mock.calls.map((c) => c[0])).toEqual(['task.created', 'task.assigned']);
  });
});
