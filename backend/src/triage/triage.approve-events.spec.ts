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
      $executeRaw: jest.fn(async () => 0),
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
    const projects = {
      createInTx: jest.fn(async () => ({ id: 'proj-new', projectNumber: 'P-00009' })),
    };
    const service = new TriageService(
      { get: jest.fn() } as any,
      {} as any,
      workspaceContext,
      projects as any,
      tasks as any,
    );
    return { service, tasks, events, projects };
  }

  it('only forwards triage project fields even for unvalidated service input', async () => {
    const { service, projects } = setup();
    const allowed = {
      title: 'Launch',
      clientName: 'Example',
      description: 'Release',
      priority: 'HIGH',
    } as const;
    const input = { ...allowed, organizationId: 'foreign', flatFeeInvoicedAt: new Date() };
    await service.createProjectFromUnassigned('ws-1', user, ['p2'], input);
    expect(projects.createInTx).toHaveBeenCalledWith(expect.anything(), 'ws-1', user, allowed);
  });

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

// PO-TRIAGE-CTX-R8: grouping proposals into a new project applies them inside one
// transaction with a per-item try/catch. A database error must undo only that
// item, and events must go out only for tasks that are really committed.
describe('createProjectFromUnassigned: per-item savepoints (PO-TRIAGE-CTX-R8)', () => {
  const user = { id: 'reviewer-1' } as any;

  /**
   * A tx that behaves like Postgres: after a statement error every further
   * statement fails ("current transaction is aborted") until the caller rolls
   * back to the savepoint, and a COMMIT of an aborted tx becomes a ROLLBACK.
   */
  function setup(failing: Record<string, 'db' | 'db-after-push'>) {
    const sql: string[] = [];
    let aborted = false;
    let inSavepoint = false;
    const committed: string[] = [];
    const exec = jest.fn(async (strings: TemplateStringsArray) => {
      const stmt = strings.join('');
      sql.push(stmt);
      if (stmt.startsWith('ROLLBACK TO SAVEPOINT')) aborted = false;
      else if (aborted) throw new Error('current transaction is aborted');
      inSavepoint = stmt.startsWith('SAVEPOINT');
      return 0;
    });
    const tx = { $executeRaw: exec } as any;
    const events: string[] = [];
    const tasks = {
      emitTaskCreated: jest.fn((_w: string, _u: any, t: any) => events.push(t.id)),
    };
    let committedByTx = true;
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, cb: any) => {
        const out = await cb(tx);
        if (aborted)
          committedByTx = false; // the COMMIT of an aborted tx is a ROLLBACK
        else committed.push('commit');
        return out;
      }),
    } as any;
    const service = new TriageService(
      { get: jest.fn() } as any,
      {} as any,
      workspaceContext,
      { createInTx: jest.fn(async () => ({ id: 'proj-new', projectNumber: 'P-00009' })) } as any,
      tasks as any,
    );
    jest.spyOn(service as any, 'approveInTx').mockImplementation(async (...args: any[]) => {
      const id = args[3] as string;
      const created = args[6] as any[];
      if (aborted) throw new Error('current transaction is aborted');
      if (failing[id] === 'db') {
        aborted = true; // a Postgres error inside the item
        throw new Error('duplicate key value violates unique constraint');
      }
      created.push({ id: `task-${id}`, projectId: 'proj-new' });
      if (failing[id] === 'db-after-push') {
        aborted = true;
        throw new Error('stamp failed');
      }
      return { id };
    });
    return {
      service,
      sql,
      events,
      tasks,
      isCommitted: () => committedByTx && !aborted,
      inSavepoint: () => inSavepoint,
    };
  }

  it('a database error in one item leaves the others applied and announced', async () => {
    const { service, sql, events, isCommitted } = setup({ p2: 'db' });
    const res = await service.createProjectFromUnassigned('ws-1', user, ['p1', 'p2', 'p3'], {
      title: 'New',
      clientName: 'Acme',
    });
    expect(res.applied).toBe(2);
    expect(events).toEqual(['task-p1', 'task-p3']);
    expect(isCommitted()).toBe(true);
    // One savepoint per item, released on success, rolled back to on failure.
    expect(sql).toEqual([
      'SAVEPOINT triage_apply_item',
      'RELEASE SAVEPOINT triage_apply_item',
      'SAVEPOINT triage_apply_item',
      'ROLLBACK TO SAVEPOINT triage_apply_item',
      'RELEASE SAVEPOINT triage_apply_item',
      'SAVEPOINT triage_apply_item',
      'RELEASE SAVEPOINT triage_apply_item',
    ]);
  });

  it('a task collected before its item failed is not announced', async () => {
    const { service, events } = setup({ p1: 'db-after-push' });
    const res = await service.createProjectFromUnassigned('ws-1', user, ['p1', 'p2'], {
      title: 'New',
      clientName: 'Acme',
    });
    expect(res.applied).toBe(1);
    expect(events).toEqual(['task-p2']);
  });

  it('if the savepoint rollback itself fails the whole call fails and nothing is announced', async () => {
    const { service, events } = setup({ p1: 'db-after-push' });
    // Break the connection: ROLLBACK TO throws too.
    const ctx = (service as any).workspaceContext;
    const original = ctx.runForUser;
    ctx.runForUser = jest.fn(async (u: any, cb: any, w: any) =>
      original(
        u,
        (tx: any) => {
          const exec = tx.$executeRaw;
          tx.$executeRaw = jest.fn(async (s: TemplateStringsArray) => {
            if (s.join('').startsWith('ROLLBACK TO')) throw new Error('connection lost');
            return exec(s);
          });
          return cb(tx);
        },
        w,
      ),
    );
    await expect(
      service.createProjectFromUnassigned('ws-1', user, ['p1', 'p2'], {
        title: 'N',
        clientName: 'A',
      }),
    ).rejects.toThrow('connection lost');
    expect(events).toEqual([]);
  });
});
