import {
  AuditService,
  AUDIT_LOG_FAILURES,
  AUDIT_READ_PAGE_CAP,
  resetAuditLogFailuresForTests,
} from './audit.service';
import { AuditAction } from '@prisma/client';

/**
 * AuditService.log must write a row that references a just-inserted parent on
 * the caller's transaction. Opening runInWorkspace for that write uses a
 * second pooled connection, which cannot see the uncommitted parent, and
 * Postgres rejects it with audit_logs_projectId_fkey.
 */

const dto = {
  workspaceId: 'ws1',
  userId: 'u1',
  projectId: 'p-new',
  action: AuditAction.CREATE,
  resource: 'Project',
  resourceId: 'p-new',
  details: { projectNumber: 'PROJ-2026-000001' },
};

function makeService(opts?: {
  txCreate?: jest.Mock;
  runInWorkspace?: jest.Mock;
  prismaCreate?: jest.Mock;
}) {
  const txCreate = opts?.txCreate ?? jest.fn(async ({ data }) => ({ id: 'audit-1', ...data }));
  const callerTx = { auditLog: { create: txCreate } };
  const runInWorkspace =
    opts?.runInWorkspace ??
    jest.fn(async (_ws: string, _uid: string, fn: (t: any) => any) =>
      fn({ auditLog: { create: jest.fn(async () => ({ id: 'audit-other' })) } }),
    );
  const prismaCreate = opts?.prismaCreate ?? jest.fn(async () => ({ id: 'audit-bare' }));
  const svc = new AuditService(
    { auditLog: { create: prismaCreate } } as any,
    { runInWorkspace } as any,
  );
  return { svc, callerTx, txCreate, runInWorkspace, prismaCreate };
}

describe('AuditService.log', () => {
  it('writes on the caller transaction and does not open a second connection', async () => {
    const { svc, callerTx, txCreate, runInWorkspace, prismaCreate } = makeService();

    const row = await svc.log(dto, callerTx as any);

    expect(row).toMatchObject({ id: 'audit-1', projectId: 'p-new' });
    expect(txCreate).toHaveBeenCalledWith({ data: dto });
    expect(runInWorkspace).not.toHaveBeenCalled();
    expect(prismaCreate).not.toHaveBeenCalled();
  });

  it('rethrows a failure on the caller transaction instead of swallowing it', async () => {
    const fk = new Error('Foreign key constraint violated: audit_logs_projectId_fkey (index)');
    const { svc, callerTx } = makeService({
      txCreate: jest.fn(async () => {
        throw fk;
      }),
    });

    await expect(svc.log(dto, callerTx as any)).rejects.toBe(fk);
  });

  it('still uses runInWorkspace when no caller transaction is passed', async () => {
    const { svc, runInWorkspace, prismaCreate } = makeService();

    const row = await svc.log(dto);

    expect(row).toMatchObject({ id: 'audit-other' });
    expect(runInWorkspace).toHaveBeenCalledWith('ws1', 'u1', expect.any(Function));
    expect(prismaCreate).not.toHaveBeenCalled();
  });

  it('logs and returns null when a standalone write fails', async () => {
    const { svc } = makeService({
      runInWorkspace: jest.fn(async () => {
        throw new Error('connection reset');
      }),
    });

    await expect(svc.log(dto)).resolves.toBeNull();
  });

  it('falls back to a bare create when the DTO has no workspaceId', async () => {
    const { svc, runInWorkspace, prismaCreate } = makeService();
    const unscoped = { ...dto, workspaceId: undefined };

    await svc.log(unscoped);

    expect(prismaCreate).toHaveBeenCalledWith({ data: unscoped });
    expect(runInWorkspace).not.toHaveBeenCalled();
  });
});

/**
 * PO-MASS-4: log() must not hand the whole DTO to Prisma. A caller that
 * smuggles a real AuditLog column it must not control (id, timestamp) into the
 * object must see it dropped; the normal fields must land unchanged.
 */
describe('AuditService.log explicit picks (PO-MASS-4)', () => {
  it('drops caller-supplied id and timestamp from the create data on the tx path', async () => {
    const { svc, callerTx, txCreate } = makeService();
    const smuggled = {
      ...dto,
      id: 'attacker-chosen-id',
      timestamp: new Date('1999-01-01T00:00:00Z'),
    };

    await svc.log(smuggled as any, callerTx as any);

    const { data } = txCreate.mock.calls[0][0];
    expect(data).not.toHaveProperty('id');
    expect(data).not.toHaveProperty('timestamp');
    expect(data).toEqual({
      workspaceId: 'ws1',
      userId: 'u1',
      projectId: 'p-new',
      action: AuditAction.CREATE,
      resource: 'Project',
      resourceId: 'p-new',
      details: { projectNumber: 'PROJ-2026-000001' },
      ipAddress: undefined,
      userAgent: undefined,
    });
  });

  it('drops caller-supplied id and timestamp on the bare-create fallback path', async () => {
    const { svc, prismaCreate } = makeService();
    const smuggled = {
      ...dto,
      workspaceId: undefined,
      id: 'attacker-chosen-id',
      timestamp: new Date('1999-01-01T00:00:00Z'),
    };

    await svc.log(smuggled as any);

    const { data } = prismaCreate.mock.calls[0][0];
    expect(data).not.toHaveProperty('id');
    expect(data).not.toHaveProperty('timestamp');
    expect(data.projectId).toBe('p-new');
    expect(data.action).toBe(AuditAction.CREATE);
  });

  it('drops caller-supplied id and timestamp on the runInWorkspace path', async () => {
    const innerCreate = jest.fn(async ({ data }: any) => ({ id: 'audit-other', ...data }));
    const { svc, runInWorkspace } = makeService({
      runInWorkspace: jest.fn(async (_ws: string, _uid: string, fn: (t: any) => any) =>
        fn({ auditLog: { create: innerCreate } }),
      ),
    });
    const smuggled = {
      ...dto,
      id: 'attacker-chosen-id',
      timestamp: new Date('1999-01-01T00:00:00Z'),
    };

    await svc.log(smuggled as any);

    expect(runInWorkspace).toHaveBeenCalledWith('ws1', 'u1', expect.any(Function));
    expect(innerCreate).toHaveBeenCalledTimes(1);
    const { data } = innerCreate.mock.calls[0][0];
    expect(data).not.toHaveProperty('id');
    expect(data).not.toHaveProperty('timestamp');
    expect(data).toEqual({
      workspaceId: 'ws1',
      userId: 'u1',
      projectId: 'p-new',
      action: AuditAction.CREATE,
      resource: 'Project',
      resourceId: 'p-new',
      details: { projectNumber: 'PROJ-2026-000001' },
      ipAddress: undefined,
      userAgent: undefined,
    });
  });
});

/**
 * PO-SILENT-4: a failed standalone audit write must be a loud, countable
 * ERROR (action name + lost-row counter), while the user's request still
 * succeeds (the method resolves, never throws, for the no-tx shape).
 */
describe('AuditService.log lost-row signalling (PO-SILENT-4)', () => {
  beforeEach(() => resetAuditLogFailuresForTests());

  it('logs at error level with the action name and bumps the lost-row counter', async () => {
    const dbFailure = new Error('connection reset by peer');
    const { svc } = makeService({
      runInWorkspace: jest.fn(async () => {
        throw dbFailure;
      }),
    });
    const error = jest.fn();
    (svc as any).logger = {
      error: (message: string) => error(message),
      warn: jest.fn(),
      log: jest.fn(),
      debug: jest.fn(),
    };

    // The request path must NOT fail because the audit row was lost.
    await expect(svc.log(dto)).resolves.toBeNull();

    expect(error).toHaveBeenCalledTimes(1);
    const [line] = error.mock.calls[0];
    expect(line).toContain(`action=${AuditAction.CREATE}`);
    expect(line).toContain('lost row');
    expect(line).toContain('lostSoFar=1');
    expect(line).toContain('connection reset by peer');
    expect(AUDIT_LOG_FAILURES).toBe(1);
  });

  it('the counter accumulates across consecutive lost rows', async () => {
    const { svc } = makeService({
      runInWorkspace: jest.fn(async () => {
        throw new Error('connection reset by peer');
      }),
    });
    (svc as any).logger = {
      error: jest.fn(),
      warn: jest.fn(),
      log: jest.fn(),
      debug: jest.fn(),
    };

    await svc.log(dto);
    await svc.log(dto);

    expect(AUDIT_LOG_FAILURES).toBe(2);
  });

  it('does not touch the counter on a successful write', async () => {
    const { svc } = makeService();
    (svc as any).logger = {
      error: jest.fn(),
      warn: jest.fn(),
      log: jest.fn(),
      debug: jest.fn(),
    };

    await expect(svc.log(dto)).resolves.toMatchObject({ id: 'audit-other' });
    expect(AUDIT_LOG_FAILURES).toBe(0);
  });
});

describe('AuditService.findAll (PO-B93-3: workspaceId pinned)', () => {
  it('pins workspaceId in the where clause even when the caller omits it', async () => {
    const findMany = jest.fn(async () => []);
    const count = jest.fn(async () => 0);
    const runForUser = jest.fn(async (_user: any, fn: (t: any) => any, _ws: string) =>
      fn({
        auditLog: {
          findMany,
          count,
        },
      }),
    );
    const svc = new AuditService({} as any, { runForUser } as any);

    await svc.findAll('ws1', { id: 'u1' } as any);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: 'ws1' }),
      }),
    );
    expect(count).toHaveBeenCalledWith({
      where: expect.objectContaining({ workspaceId: 'ws1' }),
    });
  });

  it('keeps caller-supplied where filters and still pins workspaceId', async () => {
    const findMany = jest.fn(async () => []);
    const count = jest.fn(async () => 0);
    const runForUser = jest.fn(async (_user: any, fn: (t: any) => any, _ws: string) =>
      fn({
        auditLog: {
          findMany,
          count,
        },
      }),
    );
    const svc = new AuditService({} as any, { runForUser } as any);

    await svc.findAll('ws1', { id: 'u1' } as any, {
      where: { action: AuditAction.CREATE },
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: 'ws1',
          action: AuditAction.CREATE,
        }),
      }),
    );
  });

  it('the pinned workspaceId wins when the caller passes a different one in where', async () => {
    // A caller who passes `where: { workspaceId: 'other' }` must not widen the
    // RLS scope: the pinned workspaceId (the one the route resolved for the
    // authenticated user) overwrites whatever the caller supplied.
    const findMany = jest.fn(async (_args: any) => []);
    const count = jest.fn(async (_args: any) => 0);
    const runForUser = jest.fn(async (_user: any, fn: (t: any) => any, _ws: string) =>
      fn({
        auditLog: {
          findMany,
          count,
        },
      }),
    );
    const svc = new AuditService({} as any, { runForUser } as any);

    await svc.findAll('ws-pinned', { id: 'u1' } as any, {
      where: { workspaceId: 'ws-caller-supplied' },
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: 'ws-pinned',
        }),
      }),
    );
    expect(count).toHaveBeenCalledWith({
      where: expect.objectContaining({ workspaceId: 'ws-pinned' }),
    });
    // The caller's workspaceId must not survive into the query.
    expect(findMany.mock.calls[0][0].where.workspaceId).toBe('ws-pinned');
    expect(count.mock.calls[0][0].where.workspaceId).toBe('ws-pinned');
  });
});

describe('AuditService F92-16 read caps', () => {
  function readService() {
    const findMany = jest.fn(async (_args: any) => []);
    const runForUser = jest.fn(async (_user: any, fn: (t: any) => any, _ws: string) =>
      fn({ auditLog: { findMany } }),
    );
    const svc = new AuditService({} as any, { runForUser } as any);
    return { svc, findMany };
  }

  it('findByProject caps the read at AUDIT_READ_PAGE_CAP, newest first', async () => {
    const { svc, findMany } = readService();
    await svc.findByProject('ws1', { id: 'u1' } as any, 'p1');
    const arg = findMany.mock.calls[0][0];
    expect(arg.take).toBe(AUDIT_READ_PAGE_CAP);
    expect(arg.orderBy).toEqual({ timestamp: 'desc' });
  });

  it('findByResource caps the read at AUDIT_READ_PAGE_CAP, newest first', async () => {
    const { svc, findMany } = readService();
    await svc.findByResource('ws1', { id: 'u1' } as any, 'Task', 't1');
    const arg = findMany.mock.calls[0][0];
    expect(arg.take).toBe(AUDIT_READ_PAGE_CAP);
    expect(arg.orderBy).toEqual({ timestamp: 'desc' });
  });
});
