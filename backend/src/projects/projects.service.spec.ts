import {
  ProjectsService,
  PROJECT_CREATED_EVENT,
  PROJECT_STATUS_CHANGED_EVENT,
} from './projects.service';
import { ProjectStatus } from '@prisma/client';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

/**
 * Unit tests for the Wave 2 project features on ProjectsService: custom-field
 * merge into metadata, and the project.created / project.status_changed domain
 * events. (Recurrence materialization lives in ProjectsRecurrenceService and is
 * covered by projects-recurrence.service.spec.ts.)
 *
 * Mirrors the suite test style (tasks.service.spec.ts): hand-rolled mocks where
 * workspaceContext.runForUser invokes the callback with a fake tx, so we
 * exercise the real method bodies without a DB.
 */

const user = { id: 'u1', email: 'a@x.co', role: 'ADMIN' } as any;

function makeService(
  opts: {
    tx?: any;
    validateValues?: (...args: any[]) => Promise<any>;
  } = {},
) {
  const tx = opts.tx ?? {};
  const workspaceContext = {
    runForUser: jest.fn(async (_u: any, fn: (t: any) => any) => fn(tx)),
  };
  const emit = jest.fn();
  const auditService = { log: jest.fn(async () => undefined) };
  const customFields = opts.validateValues
    ? { validateValues: jest.fn(opts.validateValues) }
    : undefined;

  const svc = new ProjectsService(
    {} as any, // prisma
    auditService as any,
    workspaceContext as any,
    { emit } as any, // eventEmitter
    customFields as any, // optional CustomFieldsValidator
  );

  return { svc, tx, emit, auditService, customFields };
}

describe('ProjectsService.create — custom fields + project.created event', () => {
  it('validates customFields via the service and merges into metadata.customFields', async () => {
    const created = { id: 'p1', projectNumber: 'PROJ-1', metadata: {} };
    const projectCreate = jest.fn(async () => created);
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: 'ws1' }]),
      project: { findFirst: jest.fn(async () => null), create: projectCreate },
    };
    const { svc, emit, customFields } = makeService({
      tx,
      validateValues: async () => ({ priority_score: 7 }),
    });

    const result = await svc.create('ws1', user, {
      title: 'T',
      clientName: 'C',
      customFields: { priority_score: '7' },
    } as any);

    // Validator called with (tx, workspaceId, 'PROJECT', incoming).
    expect(customFields!.validateValues).toHaveBeenCalledWith(tx, 'ws1', 'PROJECT', {
      priority_score: '7',
    });
    // Normalized values folded under metadata.customFields; raw key not leaked.
    const data = (projectCreate as jest.Mock).mock.calls[0][0].data;
    expect(data.metadata).toEqual({ customFields: { priority_score: 7 } });
    expect(data.customFields).toBeUndefined();
    // project.created emitted AFTER create with the right payload.
    expect(emit).toHaveBeenCalledWith(PROJECT_CREATED_EVENT, {
      workspaceId: 'ws1',
      projectId: 'p1',
      actorId: 'u1',
      project: created,
    });
    expect(result).toBe(created);
  });

  it('throws BadRequest when customFields supplied but no service is wired', async () => {
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: 'ws1' }]),
      project: { findFirst: jest.fn(async () => null), create: jest.fn() },
    };
    const { svc } = makeService({ tx }); // no validateValues

    await expect(
      svc.create('ws1', user, {
        title: 'T',
        clientName: 'C',
        customFields: { note: 'hi' },
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('still emits project.created with no customFields', async () => {
    const created = { id: 'p2', projectNumber: 'PROJ-2' };
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: 'ws1' }]),
      project: { findFirst: jest.fn(async () => null), create: jest.fn(async () => created) },
    };
    const { svc, emit } = makeService({ tx });

    await svc.create('ws1', user, { title: 'T', clientName: 'C' } as any);

    expect(emit).toHaveBeenCalledWith(
      PROJECT_CREATED_EVENT,
      expect.objectContaining({ projectId: 'p2', actorId: 'u1' }),
    );
  });

  // The CREATE audit references the project row this transaction just inserted.
  // It has to run on that same tx. A second connection cannot see the
  // uncommitted row, and Postgres rejects it with audit_logs_projectId_fkey.
  it('writes the CREATE audit on the same transaction as the project insert', async () => {
    const created = { id: 'p-new', projectNumber: 'PROJ-2026-000001' };
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: 'ws1' }]),
      project: { findFirst: jest.fn(async () => null), create: jest.fn(async () => created) },
    };
    const { svc, auditService } = makeService({ tx });

    await svc.create('ws1', user, { title: 'T', clientName: 'Acme' } as any);

    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws1',
        userId: 'u1',
        projectId: 'p-new',
        action: 'CREATE',
        resource: 'Project',
        resourceId: 'p-new',
        details: { projectNumber: 'PROJ-2026-000001' },
      }),
      tx,
    );
  });
});

describe('ProjectsService.updateStatus — project.status_changed event', () => {
  it('emits with the real fromStatus->toStatus, reading the prior status first', async () => {
    const updated = { id: 'p1', projectNumber: 'PROJ-1', status: ProjectStatus.IN_PROGRESS };
    const tx = {
      project: {
        findUnique: jest.fn(async () => ({ status: ProjectStatus.NEW })),
        update: jest.fn(async () => updated),
      },
    };
    const { svc, emit } = makeService({ tx });

    await svc.updateStatus('ws1', user, 'p1', ProjectStatus.IN_PROGRESS);

    expect(emit).toHaveBeenCalledWith(PROJECT_STATUS_CHANGED_EVENT, {
      workspaceId: 'ws1',
      projectId: 'p1',
      fromStatus: ProjectStatus.NEW,
      toStatus: ProjectStatus.IN_PROGRESS,
      actorId: 'u1',
      project: updated,
    });
  });

  it('does NOT emit when the status is unchanged', async () => {
    const tx = {
      project: {
        findUnique: jest.fn(async () => ({ status: ProjectStatus.IN_PROGRESS })),
        update: jest.fn(async () => ({ id: 'p1', status: ProjectStatus.IN_PROGRESS })),
      },
    };
    const { svc, emit } = makeService({ tx });

    await svc.updateStatus('ws1', user, 'p1', ProjectStatus.IN_PROGRESS);

    expect(emit).not.toHaveBeenCalled();
  });
});

describe('ProjectsService.findOne — CLIENT-role quote metadata masking', () => {
  const client = { id: 'c1', email: 'client@x.co', role: 'CLIENT' } as any;
  const staff = { id: 'u1', email: 'a@x.co', role: 'ADMIN' } as any;
  const PROJECT_META = {
    quote: {
      customer_ops_quote_id: 'q-1',
      number: 'Q-2026-0001',
      version: 1,
      share_url: 'https://customers.example.dev/q/tok',
      schedule_ids: ['sched-1'],
    },
    quoteSummary: { title: 'Order Pad', currency: 'USD', status: 'accepted' },
  };
  const projectRow = () => ({
    id: 'p1',
    projectNumber: 'PROJ-1',
    title: 'Order Pad',
    metadata: PROJECT_META,
    defaultBillRate: '150.0000',
    budgetAmount: '4300.00',
    billingNotes: 'Quote Q-2026-0001 v1',
  });

  it('strips quote foreign ids + commercial columns for a CLIENT caller', async () => {
    const tx = { project: { findFirst: jest.fn(async () => projectRow()) } };
    const { svc } = makeService({ tx });
    const out: any = await svc.findOne('ws1', client, 'p1');
    expect(out.quote).toEqual({
      number: 'Q-2026-0001',
      version: 1,
      share_url: 'https://customers.example.dev/q/tok',
    });
    expect(out).not.toHaveProperty('defaultBillRate');
    expect(out).not.toHaveProperty('budgetAmount');
    expect(out).not.toHaveProperty('billingNotes');
    const wire = JSON.stringify(out);
    expect(wire).not.toContain('customer_ops_quote_id');
    expect(wire).not.toContain('sched-1');
  });

  it('leaves quote foreign ids + commercial columns for a STAFF caller', async () => {
    const tx = { project: { findFirst: jest.fn(async () => projectRow()) } };
    const { svc } = makeService({ tx });
    const out: any = await svc.findOne('ws1', staff, 'p1');
    expect(out.quote).toEqual(PROJECT_META.quote);
    expect(out.defaultBillRate).toBe('150.0000');
  });
});

describe('ProjectsService.findOne — visibility (a project id is not a pass)', () => {
  function serviceFor(row: any, manages = false) {
    const findFirst = jest.fn(async () => row);
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: any) => fn({ project: { findFirst } })),
    };
    const membership = { hasManagementRole: jest.fn(async () => manages) };
    const svc = new ProjectsService(
      {} as any,
      { log: jest.fn() } as any,
      workspaceContext as any,
      { emit: jest.fn() } as any,
      undefined,
      membership as any,
    );
    return { svc, findFirst, membership };
  }
  const whereOf = (findFirst: jest.Mock) => findFirst.mock.calls[0][0].where;

  it('refuses a STAFF user who is not on the project with 404, not the row', async () => {
    const { svc, findFirst } = serviceFor(null);
    const staff = { id: 's1', role: 'STAFF' } as any;
    await expect(svc.findOne('ws1', staff, 'p1')).rejects.toBeInstanceOf(NotFoundException);
    expect(whereOf(findFirst)).toEqual({
      AND: [
        { id: 'p1' },
        {
          OR: [
            { assignedToId: 's1' },
            { createdById: 's1' },
            { tasks: { some: { assignedToId: 's1' } } },
            // New with project members: a row on the project also grants it.
            { members: { some: { userKey: 's1' } } },
          ],
        },
      ],
    });
  });

  it('refuses a CLIENT user who is not the contact or creator', async () => {
    const { svc, findFirst } = serviceFor(null);
    const client = { id: 'c1', role: 'CLIENT' } as any;
    await expect(svc.findOne('ws1', client, 'p1')).rejects.toBeInstanceOf(NotFoundException);
    expect(whereOf(findFirst)).toEqual({
      AND: [
        { id: 'p1' },
        {
          OR: [
            { createdById: 'c1' },
            { contact: { userId: 'c1' } },
            { members: { some: { userKey: 'c1' } } },
          ],
        },
      ],
    });
  });

  it('does not narrow for ADMIN, MANAGER, or STAFF with a workspace management role', async () => {
    for (const [role, manages] of [
      ['ADMIN', false],
      ['MANAGER', false],
      ['STAFF', true],
    ] as const) {
      const { svc, findFirst } = serviceFor({ id: 'p1', metadata: {} }, manages);
      await svc.findOne('ws1', { id: 'u', role } as any, 'p1');
      expect(whereOf(findFirst)).toEqual({ AND: [{ id: 'p1' }, {}] });
    }
  });

  it('asks the membership service about the ACTIVE workspace', async () => {
    const { svc, membership } = serviceFor({ id: 'p1', metadata: {} });
    const staff = { id: 's1', role: 'STAFF' } as any;
    await svc.findOne('ws-active', staff, 'p1');
    expect(membership.hasManagementRole).toHaveBeenCalledWith(staff, 'ws-active');
  });
});

describe('ProjectsService.findAll — CLIENT-role masking on the list', () => {
  const client = { id: 'c1', email: 'client@x.co', role: 'CLIENT' } as any;
  const staff = { id: 'u1', email: 'a@x.co', role: 'ADMIN' } as any;
  const PROJECT_META = {
    quote: {
      customer_ops_quote_id: 'q-1',
      number: 'Q-2026-0001',
      version: 1,
      share_url: 'https://customers.example.dev/q/tok',
      schedule_ids: ['sched-1'],
    },
    quoteSummary: { title: 'Order Pad', currency: 'USD', status: 'accepted' },
  };
  const projectRow = () => ({
    id: 'p1',
    projectNumber: 'PROJ-1',
    title: 'Order Pad',
    metadata: PROJECT_META,
    defaultBillRate: '150.0000',
    budgetAmount: '4300.00',
    budgetHours: '40',
    billingNotes: 'Quote Q-2026-0001 v1',
  });

  const makeListTx = (orgRow: any = { id: 'org-1' }) => ({
    organization: { findFirst: jest.fn(async () => orgRow) },
    project: {
      findMany: jest.fn(async () => [projectRow()]),
      count: jest.fn(async () => 1),
    },
    task: { groupBy: jest.fn(async () => []) },
    timeEntry: { groupBy: jest.fn(async () => []) },
  });

  it('strips commercial columns + quote ids + budgetSummary for a CLIENT caller', async () => {
    const { svc } = makeService({ tx: makeListTx() });
    const out: any = await svc.findAll('ws1', client, {
      skip: 0,
      take: 20,
      where: {},
      orderBy: { createdAt: 'desc' },
    });
    const p = out.projects[0];
    expect(p).not.toHaveProperty('defaultBillRate');
    expect(p).not.toHaveProperty('budgetAmount');
    expect(p).not.toHaveProperty('budgetHours');
    expect(p).not.toHaveProperty('billingNotes');
    expect(p.budgetSummary).toBeUndefined();
    expect(p.taskStats).toEqual({ total: 0, completed: 0 });
    expect(p.quote).toEqual({
      number: 'Q-2026-0001',
      version: 1,
      share_url: 'https://customers.example.dev/q/tok',
    });
    const wire = JSON.stringify(p);
    expect(wire).not.toContain('customer_ops_quote_id');
    expect(wire).not.toContain('sched-1');
    expect(wire).not.toContain('150.0000');
    expect(wire).not.toContain('4300');
  });

  it('leaves commercial columns + budgetSummary for a STAFF caller', async () => {
    const { svc } = makeService({ tx: makeListTx() });
    const out: any = await svc.findAll('ws1', staff, {});
    const p = out.projects[0];
    expect(p.defaultBillRate).toBe('150.0000');
    expect(p.budgetSummary.budgetAmount).toBe('4300.00');
    expect(p.budgetSummary.budgetHours).toBe(40);
  });

  it('passes exact federated id filters to both the project page and total count', async () => {
    const tx = makeListTx();
    const { svc } = makeService({ tx });
    const where = {
      customerOpsCustomerId: '550e8400-e29b-41d4-a716-446655440000',
      contactOpsContactId: '6ba7b810-9dad-41d1-80b4-00c04fd430c8',
    };

    await svc.findAll('ws1', staff, { where });

    expect(tx.project.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(tx.project.count).toHaveBeenCalledWith({ where });
  });

  describe('organizationId (PO-CLIENT-PICK-1 B1/B3)', () => {
    it('narrows the project query by the client', async () => {
      const tx = makeListTx();
      const { svc } = makeService({ tx });
      await svc.findAll('ws1', staff, { where: { organizationId: 'org-1' } });
      expect(tx.project.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: 'org-1' } }),
      );
      expect(tx.project.count).toHaveBeenCalledWith({ where: { organizationId: 'org-1' } });
      expect(tx.organization.findFirst).toHaveBeenCalledWith({
        where: { id: 'org-1', workspaceId: 'ws1' },
        select: { id: true },
      });
    });

    it('404s on a client that is not in the active workspace', async () => {
      const { svc } = makeService({ tx: makeListTx(null) });
      await expect(
        svc.findAll('ws1', staff, { where: { organizationId: 'org-foreign' } }),
      ).rejects.toMatchObject({ status: 404, message: 'Organization not found' });
    });

    it('skips the tenancy check when no client is picked', async () => {
      const tx = makeListTx();
      const { svc } = makeService({ tx });
      await svc.findAll('ws1', staff, { where: {} });
      expect(tx.organization.findFirst).not.toHaveBeenCalled();
    });
  });
});

describe('ProjectsService — safe User selects (never the full User row)', () => {
  const SAFE_USER_SELECT = {
    select: { id: true, email: true, firstName: true, lastName: true },
  };

  it('findOne selects safe User fields for createdBy/assignedTo', async () => {
    const findUnique = jest.fn(async () => ({
      id: 'p1',
      projectNumber: 'PROJ-1',
      metadata: {},
      createdBy: {},
      assignedTo: {},
    }));
    const tx = { project: { findFirst: findUnique } };
    const { svc } = makeService({ tx });
    await svc.findOne('ws1', user, 'p1');
    const args = (findUnique as jest.Mock).mock.calls[0][0];
    expect(args.include.createdBy).toEqual(SAFE_USER_SELECT);
    expect(args.include.assignedTo).toEqual(SAFE_USER_SELECT);
  });

  it('update selects safe User fields for createdBy/assignedTo', async () => {
    const update = jest.fn(async () => ({ id: 'p1', projectNumber: 'PROJ-1', metadata: {} }));
    const tx = { project: { update } };
    const { svc } = makeService({ tx });
    await svc.update('ws1', user, 'p1', { title: 'T' } as any);
    const args = (update as jest.Mock).mock.calls[0][0];
    expect(args.include.createdBy).toEqual(SAFE_USER_SELECT);
    expect(args.include.assignedTo).toEqual(SAFE_USER_SELECT);
  });

  it('updateStatus selects safe User fields for createdBy/assignedTo', async () => {
    const update = jest.fn(async () => ({
      id: 'p1',
      projectNumber: 'PROJ-1',
      status: ProjectStatus.IN_PROGRESS,
    }));
    const tx = {
      project: {
        findUnique: jest.fn(async () => ({ status: ProjectStatus.NEW })),
        update,
      },
    };
    const { svc } = makeService({ tx });
    await svc.updateStatus('ws1', user, 'p1', ProjectStatus.IN_PROGRESS);
    const args = (update as jest.Mock).mock.calls[0][0];
    expect(args.include.createdBy).toEqual(SAFE_USER_SELECT);
    expect(args.include.assignedTo).toEqual(SAFE_USER_SELECT);
  });

  it('create selects safe User fields for createdBy/assignedTo', async () => {
    const created = { id: 'p1', projectNumber: 'PROJ-1', metadata: {} };
    const create = jest.fn(async () => created);
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: 'ws1' }]),
      project: { findFirst: jest.fn(async () => null), create },
    };
    const { svc } = makeService({ tx });
    await svc.create('ws1', user, { title: 'T', clientName: 'C' } as any);
    const args = (create as jest.Mock).mock.calls[0][0];
    expect(args.include.createdBy).toEqual(SAFE_USER_SELECT);
    expect(args.include.assignedTo).toEqual(SAFE_USER_SELECT);
  });
});

describe('ProjectsService.update — invoiced flat-fee immutability', () => {
  it('rejects changing a project flat fee after it was invoiced', async () => {
    const update = jest.fn(async () => ({ id: 'p1' }));
    const findUnique = jest.fn(async () => ({
      flatFeeAmount: '1250.00',
      flatFeeInvoicedAt: new Date('2026-09-30T12:00:00Z'),
    }));
    const { svc } = makeService({ tx: { project: { findUnique, update } } });

    await expect(svc.update('ws1', user, 'p1', { flatFeeAmount: 1251 } as any)).rejects.toThrow(
      BadRequestException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('allows an idempotent rewrite of the same invoiced flat fee', async () => {
    const update = jest.fn(async () => ({ id: 'p1' }));
    const findUnique = jest.fn(async () => ({
      flatFeeAmount: '1250.00',
      flatFeeInvoicedAt: new Date('2026-09-30T12:00:00Z'),
    }));
    const { svc } = makeService({ tx: { project: { findUnique, update } } });

    await svc.update('ws1', user, 'p1', { flatFeeAmount: 1250 } as any);
    expect(update).toHaveBeenCalledTimes(1);
  });
});

describe('ProjectsService.clone', () => {
  const cloneUser = {
    id: 'operator-1',
    email: 'operator@fictional.example.com',
    role: 'ADMIN',
    keycloakId: null,
  } as any;

  const sourceProject = {
    id: 'roadmap-template',
    workspaceId: 'workspace-a',
    projectNumber: 'PROJ-2026-000001',
    title: 'Fictional Accelerator Roadmap',
    description: 'Three phases for a fictional cohort company.',
    clientName: 'Example Ventures',
    priority: 'HIGH',
    category: 'ACCELERATOR',
    tags: ['roadmap'],
    metadata: { template: true },
    status: 'IN_PROGRESS',
    dueDate: new Date('2026-01-31T00:00:00.000Z'),
    createdAt: new Date('2025-12-20T00:00:00.000Z'),
    assignedToId: 'allowed-assignee',
    contactId: null,
    organizationId: null,
    billByDefault: true,
    defaultBillRate: null,
    budgetHours: null,
    budgetAmount: null,
    roundingIncrementMinutes: null,
    roundingMode: null,
  } as any;

  function makeCloneHarness(
    overrides: {
      sourceProject?: any;
      targetWorkspace?: string;
      sourceRole?: string | null;
      tenancy?: boolean;
    } = {},
  ) {
    const sourceTx = {
      project: {
        findFirst: jest.fn(async () =>
          overrides.sourceProject !== undefined ? overrides.sourceProject : sourceProject,
        ),
      },
      task: {
        findMany: jest.fn(async () => [
          {
            id: 'task-child',
            title: 'Phase child',
            description: 'Child task',
            type: 'TASK',
            status: 'COMPLETED',
            completedAt: new Date('2026-01-07T00:00:00.000Z'),
            priority: 'MEDIUM',
            dueDate: new Date('2026-01-08T00:00:00.000Z'),
            createdAt: new Date('2026-01-02T00:00:00.000Z'),
            parentTaskId: 'task-root',
            assignedToId: 'foreign-assignee',
            recurrenceRule: null,
            recurrenceParentId: null,
            estimatedHours: 2,
            fixedAmount: null,
            billable: null,
            billRate: null,
            metadata: { customFields: { phase: 'launch', removed_key: 'drop me' } },
          },
          {
            id: 'task-root',
            title: 'Phase root',
            description: 'Root task',
            type: 'MILESTONE',
            status: 'IN_PROGRESS',
            completedAt: null,
            priority: 'HIGH',
            dueDate: new Date('2026-01-01T00:00:00.000Z'),
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            parentTaskId: null,
            assignedToId: 'allowed-assignee',
            recurrenceRule: 'FREQ=MONTHLY;INTERVAL=1',
            recurrenceParentId: null,
            estimatedHours: 4,
            fixedAmount: 100,
            billable: true,
            billRate: 80,
            metadata: { phase: 'discovery' },
          },
        ]),
      },
      taskDependency: {
        findMany: jest.fn(async () => [
          {
            predecessorId: 'task-root',
            successorId: 'task-child',
            type: 'FINISH_TO_START',
          },
          {
            predecessorId: 'external-task',
            successorId: 'task-root',
            type: 'START_TO_START',
          },
        ]),
      },
    };
    const targetTaskCreates: any[] = [];
    const targetTx = {
      organization: { findFirst: jest.fn().mockResolvedValue(null) },
      contact: { findFirst: jest.fn().mockResolvedValue(null) },
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: overrides.targetWorkspace ?? 'workspace-a' }]),
      project: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({
          ...sourceProject,
          ...data,
          id: 'cloned-roadmap',
          projectNumber: 'PROJ-2026-000002',
        })),
      },
      task: {
        create: jest.fn(async ({ data }: any) => {
          const id = data.title === 'Phase root' ? 'cloned-root' : 'cloned-child';
          const created = { id, ...data };
          targetTaskCreates.push(created);
          return created;
        }),
      },
      taskDependency: {
        create: jest.fn(async ({ data }: any) => ({ id: 'cloned-dependency', ...data })),
      },
      membership: {
        findMany: jest.fn(async () => [{ userKey: 'allowed-assignee' }]),
      },
      user: {
        findMany: jest.fn(async () => [
          { id: 'allowed-assignee', keycloakId: null },
          { id: 'foreign-assignee', keycloakId: null },
        ]),
      },
      customFieldDefinition: {
        findMany: jest.fn(async () => [{ entity: 'TASK', key: 'phase' }]),
      },
    };
    const workspaceContext = {
      resolveAuthorized: jest.fn(async () => 'workspace-a'),
      assertCanWrite: jest.fn(async () => undefined),
      runForUser: jest.fn(async (_u: any, fn: (tx: any) => any, workspaceId: string) =>
        fn(workspaceId === (overrides.targetWorkspace ?? 'workspace-a') ? targetTx : sourceTx),
      ),
    };
    const emit = jest.fn();
    const auditService = { log: jest.fn(async () => undefined) };
    const membership = {
      isTenancyEnabled: jest.fn(() => overrides.tenancy ?? true),
      getActiveMembershipRole: jest.fn(async () =>
        overrides.sourceRole === undefined ? 'MEMBER' : overrides.sourceRole,
      ),
    };
    let runCount = 0;
    const svc = new ProjectsService(
      {} as any,
      auditService as any,
      workspaceContext as any,
      { emit } as any,
      undefined,
      membership as any,
    );
    workspaceContext.runForUser.mockImplementation(async (_u: any, fn: (tx: any) => any) =>
      fn(++runCount === 1 ? sourceTx : targetTx),
    );
    return { svc, sourceTx, targetTx, targetTaskCreates, workspaceContext, emit, auditService };
  }

  it('drops corrupt organization and contact links even on same-workspace clones', async () => {
    const { svc, targetTx } = makeCloneHarness({
      sourceProject: { ...sourceProject, organizationId: 'foreign', contactId: 'foreign' },
    });
    await svc.clone(cloneUser, sourceProject.id, {}, 'workspace-a');
    expect(targetTx.project.create.mock.calls[0][0].data).toMatchObject({
      organizationId: null,
      contactId: null,
    });
  });

  describe('F87: clone() itself checks the caller can read the source workspace', () => {
    it('tenancy ON, no membership of the source workspace: 403, source never read', async () => {
      const h = makeCloneHarness({ sourceRole: null, tenancy: true });
      await expect(h.svc.clone(cloneUser, 'roadmap-template', {}, 'workspace-a')).rejects.toThrow(
        'Not a member of the requested workspace.',
      );
      expect(h.workspaceContext.runForUser).not.toHaveBeenCalled();
    });

    it('tenancy OFF, a caller-chosen workspace that is not their own: 403', async () => {
      const h = makeCloneHarness({ sourceRole: null, tenancy: false });
      await expect(
        h.svc.clone(cloneUser, 'roadmap-template', {}, 'workspace-foreign'),
      ).rejects.toThrow('Not a member of the requested workspace.');
      expect(h.workspaceContext.runForUser).not.toHaveBeenCalled();
    });

    it('tenancy OFF, the workspace the context resolves for the caller: clone runs', async () => {
      const h = makeCloneHarness({ sourceRole: null, tenancy: false });
      const result = await h.svc.clone(cloneUser, 'roadmap-template', {}, 'workspace-a');
      expect(result.project.id).toBe('cloned-roadmap');
    });

    it('a lookup failure refuses the clone (fail closed)', async () => {
      const h = makeCloneHarness();
      (h.svc as any).membership.getActiveMembershipRole.mockRejectedValue(new Error('db down'));
      await expect(h.svc.clone(cloneUser, 'roadmap-template', {}, 'workspace-a')).rejects.toThrow(
        'db down',
      );
      expect(h.workspaceContext.runForUser).not.toHaveBeenCalled();
    });
  });

  it('copies the tree, remaps parents/dependencies, shifts dates, and suppresses task events', async () => {
    const h = makeCloneHarness({ targetWorkspace: 'workspace-b' });

    const result = await h.svc.clone(
      cloneUser,
      'roadmap-template',
      { targetWorkspaceId: 'workspace-b', startDate: '2026-02-01', dueDateMode: 'shift' },
      'workspace-a',
    );

    expect(result).toMatchObject({
      taskCount: 2,
      dependencyCount: 1,
      skipped: { dependencies: 1, assignees: 1, customFields: 1 },
    });
    expect(h.targetTaskCreates.map((task) => task.id)).toEqual(['cloned-root', 'cloned-child']);
    expect(h.targetTaskCreates[0]).toMatchObject({
      parentTaskId: null,
      status: 'PENDING',
      dueDate: new Date('2026-02-01T00:00:00.000Z'),
      recurrenceRule: 'FREQ=MONTHLY;INTERVAL=1',
    });
    expect(h.targetTaskCreates[1]).toMatchObject({
      parentTaskId: 'cloned-root',
      assignedToId: null,
      dueDate: new Date('2026-02-08T00:00:00.000Z'),
      metadata: { customFields: { phase: 'launch' } },
    });
    expect(h.targetTx.taskDependency.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        predecessorId: 'cloned-root',
        successorId: 'cloned-child',
        workspaceId: 'workspace-b',
      }),
    });
    expect(h.auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'CREATE', projectId: 'cloned-roadmap' }),
      h.targetTx,
    );
    expect(h.emit).toHaveBeenCalledTimes(1);
    expect(h.emit.mock.calls[0][0]).toBe(PROJECT_CREATED_EVENT);
  });

  it('clears task dates when dueDateMode is clear', async () => {
    const h = makeCloneHarness();
    await h.svc.clone(cloneUser, 'roadmap-template', { dueDateMode: 'clear' }, 'workspace-a');

    expect(h.targetTaskCreates.every((task) => task.dueDate === null)).toBe(true);
  });

  it('keeps completedAt on a COMPLETED task when resetStatus is false, and nulls it on default clone', async () => {
    const kept = makeCloneHarness();
    await kept.svc.clone(cloneUser, 'roadmap-template', { resetStatus: false }, 'workspace-a');
    const keptChild = kept.targetTaskCreates.find((task) => task.title === 'Phase child');
    const keptRoot = kept.targetTaskCreates.find((task) => task.title === 'Phase root');
    expect(keptChild).toMatchObject({
      status: 'COMPLETED',
      completedAt: new Date('2026-01-07T00:00:00.000Z'),
    });
    expect(keptRoot).toMatchObject({ status: 'IN_PROGRESS', completedAt: null });

    const defaulted = makeCloneHarness();
    await defaulted.svc.clone(cloneUser, 'roadmap-template', {}, 'workspace-a');
    const defaultedChild = defaulted.targetTaskCreates.find((task) => task.title === 'Phase child');
    expect(defaultedChild).toMatchObject({ status: 'PENDING', completedAt: null });
  });

  it('returns not found when the source is outside the caller visibility filter', async () => {
    const h = makeCloneHarness({ sourceProject: null });
    await expect(
      h.svc.clone(cloneUser, 'hidden-project', {}, 'workspace-a'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(h.targetTx.project.create).not.toHaveBeenCalled();
  });

  it('rejects a target workspace where the caller cannot create', async () => {
    const h = makeCloneHarness({ targetWorkspace: 'workspace-b' });
    h.workspaceContext.assertCanWrite.mockRejectedValue(new ForbiddenException('target denied'));

    await expect(
      h.svc.clone(
        cloneUser,
        'roadmap-template',
        { targetWorkspaceId: 'workspace-b' },
        'workspace-a',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.targetTx.project.create).not.toHaveBeenCalled();
  });
});

/**
 * AUD-PO-1: project numbers are unique per workspace. The old generator used
 * "count of this year's projects + 1", so after a delete it re-issued a number
 * that still existed and every later create failed on the unique constraint.
 * These tests drive the real create/remove bodies against an in-memory project
 * table that enforces (workspaceId, projectNumber) uniqueness like Postgres.
 */
describe('ProjectsService.generateProjectNumber (AUD-PO-1)', () => {
  const year = new Date().getFullYear();

  function makeTable() {
    const rows: any[] = [];
    const highWater = new Map<string, number>(); // `${workspaceId}:${year}` -> last
    let lockHeld: Promise<void> | null = null;
    const order: string[] = [];
    const makeTx = (release: { fn?: () => void }, workspaceGuc = 'ws1') => ({
      // pg_advisory_xact_lock: block until the previous holder's tx ends.
      $executeRaw: jest.fn(async () => {
        while (lockHeld) await lockHeld;
        lockHeld = new Promise<void>((resolve) => {
          release.fn = () => {
            lockHeld = null;
            resolve();
          };
        });
        order.push('lock');
        return 1;
      }),
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
        const sql = strings.join('?');
        if (/current_setting\('app\.current_workspace'/.test(sql)) {
          order.push('guc');
          return [{ id: workspaceGuc }];
        }
        if (/INSERT INTO "project_number_high_water"/.test(sql)) {
          // The statement binds (year, workspaceId, workspaceId, year): the live
          // CTE first, then the INSERT. Both the INSERT's value and the ON
          // CONFLICT's GREATEST reference the CTE's live max + 1. Emulate the CTE
          // (the live max for this workspace+year) and the GREATEST advance, so
          // this harness enforces the same invariant the real statement does: a
          // counter behind its live rows must jump to the live max + 1, never
          // reissue a held number.
          const [year, workspaceId] = values;
          // Same regex as the SQL SUBSTRING: a non-matching number yields NULL,
          // which MAX ignores.
          const pattern = new RegExp(`^PROJ-${year}-([0-9]{6})$`);
          const liveMax = rows
            .filter((r) => r.workspaceId === workspaceId)
            .reduce((m, r) => {
              const hit = pattern.exec(r.projectNumber);
              return hit ? Math.max(m, Number(hit[1])) : m;
            }, 0);
          const insertValue = liveMax + 1;
          const key = `${workspaceId}:${year}`;
          const current = highWater.get(key);
          const last = current === undefined ? insertValue : Math.max(current + 1, insertValue);
          highWater.set(key, last);
          return [{ last }];
        }
        throw new Error(`unexpected raw sql: ${sql}`);
      }),
      project: {
        findFirst: jest.fn(async ({ where, orderBy }: any) => {
          order.push('read');
          const prefix = where.projectNumber.startsWith;
          const hits = rows
            .filter((r) => r.projectNumber.startsWith(prefix))
            .sort((a, b) => (a.projectNumber < b.projectNumber ? 1 : -1));
          expect(orderBy).toEqual({ projectNumber: 'desc' });
          return hits[0] ? { projectNumber: hits[0].projectNumber } : null;
        }),
        create: jest.fn(async ({ data }: any) => {
          // Yield so a concurrent create could interleave if unlocked.
          await new Promise((r) => setImmediate(r));
          if (
            rows.some(
              (r) => r.workspaceId === data.workspaceId && r.projectNumber === data.projectNumber,
            )
          ) {
            throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
          }
          const row = { id: `p${rows.length + 1}-${data.projectNumber}`, ...data };
          rows.push(row);
          return row;
        }),
        findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null),
        delete: jest.fn(async ({ where }: any) => {
          const i = rows.findIndex((r) => r.id === where.id);
          return rows.splice(i, 1)[0];
        }),
      },
    });
    const workspaceContext = {
      runForUser: jest.fn(async (_u: any, fn: (t: any) => any, workspaceId?: string) => {
        const release: { fn?: () => void } = {};
        try {
          return await fn(makeTx(release, workspaceId ?? 'ws1'));
        } finally {
          release.fn?.(); // tx end releases the xact lock
        }
      }),
    };
    const svc = new ProjectsService(
      {} as any,
      { log: jest.fn(async () => undefined) } as any,
      workspaceContext as any,
      { emit: jest.fn() } as any,
      undefined as any,
    );
    return {
      svc,
      rows,
      order,
      // Plant the high-water mark directly (the integration proof's "counter
      // behind its live rows" shape, reproduced in-memory).
      setCounter: (workspaceId: string, last: number) => {
        highWater.set(`${workspaceId}:${year}`, last);
      },
    };
  }

  const num = (n: number) => `PROJ-${year}-${String(n).padStart(6, '0')}`;

  it('create x3, delete the first, create again gets a new unique number', async () => {
    const { svc, rows } = makeTable();
    const dto = { title: 'T', clientName: 'Acme' } as any;
    const a = await svc.create('ws1', user, dto);
    await svc.create('ws1', user, dto);
    await svc.create('ws1', user, dto);
    expect(rows.map((r) => r.projectNumber)).toEqual([num(1), num(2), num(3)]);

    await svc.remove('ws1', user, a.id);
    const d = await svc.create('ws1', user, dto);

    expect(d.projectNumber).toBe(num(4));
    expect(new Set(rows.map((r) => r.projectNumber)).size).toBe(rows.length);
  });

  it('deleting a middle project does not reissue an existing number', async () => {
    const { svc } = makeTable();
    const dto = { title: 'T', clientName: 'Acme' } as any;
    await svc.create('ws1', user, dto);
    const b = await svc.create('ws1', user, dto);
    await svc.create('ws1', user, dto);
    await svc.remove('ws1', user, b.id);
    await expect(svc.create('ws1', user, dto)).resolves.toMatchObject({ projectNumber: num(4) });
  });

  it('a counter behind its live rows jumps to the live max + 1, never reissues', async () => {
    // PO-155-G1: a counter left behind its live rows (an import or restore that
    // lands projects without the counter) must not hand out a number a live row
    // already holds. Plant the counter at 2 with a live row at 3, like the
    // integration proof does, and the next mint must take 4, not 3.
    const { svc, rows, setCounter } = makeTable();
    const dto = { title: 'T', clientName: 'Acme' } as any;
    rows.push({ id: 'restored', workspaceId: 'ws1', projectNumber: num(3) });
    setCounter('ws1', 2); // counter behind the live row at 3 -> ON CONFLICT path
    const c = await svc.create('ws1', user, dto);
    expect(c.projectNumber).toBe(num(4));
    // A second create advances from there, so the counter never falls back.
    const d = await svc.create('ws1', user, dto);
    expect(d.projectNumber).toBe(num(5));
  });

  it('checks the GUC, then takes the workspace advisory lock, then reads the max', async () => {
    const { svc, rows, order } = makeTable();
    const dto = { title: 'T', clientName: 'Acme' } as any;
    await Promise.all(Array.from({ length: 5 }, () => svc.create('ws1', user, dto)));
    expect(rows.map((r) => r.projectNumber).sort()).toEqual([1, 2, 3, 4, 5].map(num));
    // GUC is read BEFORE the lock, so a no-GUC call can throw before it ever
    // serialises on a lock. With N concurrent mints every one does its (async)
    // GUC read before any can hold the lock, so the first event must be a GUC
    // check and no lock may appear before the first GUC check.
    expect(order[0]).toBe('guc');
    const firstLock = order.indexOf('lock');
    const firstGuc = order.indexOf('guc');
    expect(firstLock).toBeGreaterThanOrEqual(firstGuc);
  });

  it('throws InternalServerErrorException and never takes the lock when the GUC is unset', async () => {
    // A direct-service call outside a workspace tx (the real-world mis-calling
    // path) hands the mint a tx whose app.current_workspace GUC is unset. The
    // service must read the GUC first, fail closed, and never serialise callers
    // on the empty-string lock bucket.
    const { svc } = makeTable();
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: null }]), // GUC unset
      project: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async () => ({})),
      },
    };
    await expect((svc as any).generateProjectNumber(tx)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(tx.$executeRaw).not.toHaveBeenCalled(); // lock never taken
    expect(tx.project.findFirst).not.toHaveBeenCalled();
    expect(tx.project.create).not.toHaveBeenCalled();
  });
});

describe('PO-IDOR-B ProjectsService contactId must be in-workspace', () => {
  function world(contactInWorkspace: boolean) {
    const projectCreate = jest.fn(async ({ data }: any) => ({ id: 'p1', ...data }));
    const projectUpdate = jest.fn(async ({ data }: any) => ({ id: 'p1', ...data }));
    const contactFindFirst = jest.fn(async () => (contactInWorkspace ? { id: 'c1' } : null));
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: 'ws1' }]),
      project: {
        findFirst: jest.fn(async () => null),
        create: projectCreate,
        update: projectUpdate,
        findUnique: jest.fn(async () => null),
      },
      contact: { findFirst: contactFindFirst },
    };
    const { svc } = makeService({ tx });
    return { svc, projectCreate, projectUpdate, contactFindFirst };
  }

  it('create 404s and writes nothing when contactId is foreign', async () => {
    const { svc, projectCreate, contactFindFirst } = world(false);
    await expect(
      svc.create('ws1', user, { title: 'T', clientName: 'C', contactId: 'c-foreign' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(projectCreate).not.toHaveBeenCalled();
    // F4: the lookup where must carry workspaceId.
    expect(contactFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: 'ws1' }) }),
    );
  });

  it('create writes when contactId is in this workspace', async () => {
    const { svc, projectCreate } = world(true);
    await svc.create('ws1', user, { title: 'T', clientName: 'C', contactId: 'c1' } as any);
    expect(projectCreate).toHaveBeenCalled();
  });

  it('update 404s and writes nothing when contactId is foreign', async () => {
    const { svc, projectUpdate, contactFindFirst } = world(false);
    await expect(
      svc.update('ws1', user, 'p1', { contactId: 'c-foreign' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(projectUpdate).not.toHaveBeenCalled();
    // F4: the lookup where must carry workspaceId.
    expect(contactFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: 'ws1' }) }),
    );
  });
});

describe('Project payment writes', () => {
  const payment = { paymentStatus: 'PAID', amountPaid: 0 } as const;

  it('ignores uninitialized payment properties but refuses explicit clears', async () => {
    const update = jest.fn().mockResolvedValue({ id: 'p1' });
    const { svc } = makeService({ tx: { project: { update } } });
    const input = { title: 'Launch', amountPaid: undefined };
    await svc.update('ws1', user, 'p1', input);
    const clear = { title: 'Launch', amountPaid: null };
    await expect(svc.update('ws1', user, 'p1', clear)).rejects.toBeInstanceOf(BadRequestException);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('rejects extra payment properties even when an internal caller skips validation', async () => {
    const { svc } = makeService();
    const input = { title: 'Launch', clientName: 'Example', ...payment };
    await expect(svc.create('ws1', user, input)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.update('ws1', user, 'p1', input)).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    { invoiceNumber: 'INV-1' },
    { billingAmount: 0 },
    { billingDate: '2026-12-01' },
    { billingNotes: '' },
    { flatFeeAmount: 0 },
    { customerOpsCustomerId: null },
    { contactOpsContactId: null },
  ])('denies STAFF billing changes %j on generic create and update', async (fields) => {
    const { svc } = makeService();
    const staff = { ...user, role: 'STAFF' };
    const input = { title: 'Launch', clientName: 'Example', ...fields };
    await expect(svc.create('ws1', staff, input)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.update('ws1', staff, 'p1', input)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns 404 for a missing or out-of-scope billing target without auditing', async () => {
    const update = jest.fn().mockRejectedValue({ code: 'P2025' });
    const { svc, auditService } = makeService({ tx: { project: { update } } });
    await expect(
      svc.updateBilling('ws1', user, 'foreign', { paymentStatus: 'PAID' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(auditService.log).not.toHaveBeenCalled();
  });

  it('rejects an empty payment patch without a write or audit', async () => {
    const update = jest.fn();
    const { svc, auditService } = makeService({ tx: { project: { update } } });
    await expect(svc.updateBilling('ws1', user, 'p1', {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(update).not.toHaveBeenCalled();
    expect(auditService.log).not.toHaveBeenCalled();
  });

  it('checks the payment against the scoped invoice total before writing', async () => {
    const project = {
      findFirst: jest.fn().mockResolvedValue({ billingAmount: '10.00' }),
      update: jest.fn(),
    };
    const lock = jest.fn().mockResolvedValue([{ billingAmount: '10.00' }]);
    const { svc } = makeService({ tx: { project, $queryRaw: lock } });
    await expect(
      svc.updateBilling('ws1', user, 'p1', { amountPaid: 10.01 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(lock).toHaveBeenCalledWith(expect.anything(), 'p1', 'ws1');
    expect(lock.mock.calls[0][0].join('?')).toMatch(/FROM "projects".*FOR UPDATE/s);
    expect(project.update).not.toHaveBeenCalled();
  });

  it('checks deliberate invoice edits against the locked payment only', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ amountPaid: '12.00', billingAmount: '5.00' }]),
      project: { update: jest.fn().mockResolvedValue({ id: 'p1' }) },
    };
    const { svc, auditService } = makeService({ tx });
    await expect(svc.update('ws1', user, 'p1', { billingAmount: 0 })).rejects.toThrow(
      BadRequestException,
    );
    expect(tx.project.update).not.toHaveBeenCalled();
    expect(auditService.log).not.toHaveBeenCalled();
    await svc.update('ws1', user, 'p1', { title: 'Launch' });
    await svc.update('ws1', user, 'p1', { billingAmount: 12 });
    expect(tx.project.update).toHaveBeenCalledTimes(2);
  });

  it('MA4-2: refuses an invoice total the column would round before comparing it', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ amountPaid: '50.00', billingAmount: '60.00' }]),
      project: { update: jest.fn().mockResolvedValue({ id: 'p1' }) },
    };
    const { svc } = makeService({ tx });
    await expect(svc.update('ws1', user, 'p1', { billingAmount: 50.001 })).rejects.toThrow(
      BadRequestException,
    );
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.project.update).not.toHaveBeenCalled();
  });

  it('blocks STAFF on the dedicated billing path', async () => {
    const { svc } = makeService();
    await expect(
      svc.updateBilling('ws1', { ...user, role: 'STAFF' }, 'p1', payment),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each(['ADMIN', 'MANAGER'])(
    'scopes and audits a %s payment in one transaction',
    async (role) => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ billingAmount: 10 }]),
        project: {
          update: jest.fn().mockResolvedValue(payment),
        },
      };
      const { svc, auditService } = makeService({ tx });
      const input = { ...payment, paymentReceivedDate: '2026-12-01', organizationId: 'foreign' };
      await svc.updateBilling('ws1', { ...user, role }, 'p1', input);
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.project.update.mock.invocationCallOrder[0],
      );
      expect(tx.project.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'p1', workspaceId: 'ws1' },
          data: { ...payment, paymentReceivedDate: new Date('2026-12-01') },
        }),
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'ws1', projectId: 'p1' }),
        tx,
      );
    },
  );
});
