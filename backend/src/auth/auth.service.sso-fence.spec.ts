import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { MembershipStatus, UserRole, WorkspaceRole } from '@prisma/client';
import { ProblemDocumentException } from '../common/http/problem-document';
import { MembershipService } from '../common/workspace/membership.service';
import { AuthService } from './auth.service';
import {
  isWorkspaceLockStatement,
  rowsFromList,
  withWorkspaceLockDouble,
} from '../test-compat/workspace-lock-double';

/** The id batches passed to the ONE lock statement, in call order. */
const lockBatches = (client: any): string[][] =>
  client.$queryRaw.mock.calls
    .filter((call: any[]) => isWorkspaceLockStatement(call[0]))
    .map((call: any[]) => call[1]);

/**
 * PO-231 (3271-4): each listed transaction-client write was CALLED (a fixture
 * that skips a branch fails here), and every call of it came after a lock
 * statement whose batch held every workspace id that write needs.
 */
function expectWritesUnderLock(client: any, writes: Array<[string, string, string[]]>) {
  const raw = client.$queryRaw.mock;
  const locks = raw.calls
    .map((call: any[], i: number) => ({ call, order: raw.invocationCallOrder[i] }))
    .filter(({ call }: any) => isWorkspaceLockStatement(call[0]))
    .map(({ call, order }: any) => ({ ids: call[1] as string[], order: order as number }));
  expect(locks.length).toBeGreaterThan(0);
  for (const [model, method, ids] of writes) {
    const spy = client[model][method];
    expect({ write: `${model}.${method}`, called: spy.mock.calls.length > 0 }).toEqual({
      write: `${model}.${method}`,
      called: true,
    });
    for (const order of spy.mock.invocationCallOrder) {
      const covering = locks.filter(
        (lock: { ids: string[]; order: number }) =>
          lock.order < order && ids.every((id) => lock.ids.includes(id)),
      );
      expect({ write: `${model}.${method}`, underLock: covering.length > 0 }).toEqual({
        write: `${model}.${method}`,
        underLock: true,
      });
    }
  }
}

const ORG = 'Acme Corp!';
const SLUG = 'org-acme-corp';

function make(
  status = 'active',
  options: { tenancy?: boolean; entitlements?: boolean; access?: Record<string, unknown> } = {},
) {
  const users: any[] = [];
  const memberships: any[] = [];
  const workspaces: any[] = [
    { id: 'ws-acme', slug: SLUG, displayName: 'New workspace', status },
    { id: 'ws-bootstrap', slug: 'bootstrap', displayName: 'Bootstrap', status: 'active' },
  ];
  let committed = false;
  const prisma: any = {
    user: {
      findUnique: jest.fn(
        async ({ where }: any) =>
          users.find((u) => (where.id ? u.id === where.id : u.keycloakId === where.keycloakId)) ??
          null,
      ),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => users.find((u) => u.id === where.id)),
      findMany: jest.fn(async () => users),
      create: jest.fn(async ({ data }: any) => {
        const user = { id: `u-${users.length + 1}`, tokenVersion: 0, isActive: true, ...data };
        users.push(user);
        return user;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = users.find((u) => u.id === where.id && u.keycloakId === null);
        if (!row) return { count: 0 };
        Object.assign(row, data, { tokenVersion: row.tokenVersion + 1 });
        return { count: 1 };
      }),
    },
    workspace: {
      findUnique: jest.fn(
        async ({ where }: any) =>
          workspaces.find((w) => (where.id ? w.id === where.id : w.slug === where.slug)) ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        workspaces.filter((w) => where.id.in.includes(w.id)),
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { ...data, status: 'active' };
        workspaces.push(row);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = workspaces.find(
          (w) => w.id === where.id && w.displayName === where.displayName,
        );
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    membership: {
      findMany: jest.fn(async ({ where }: any) =>
        memberships.filter(
          (m) =>
            (!where?.userKey ||
              (typeof where.userKey === 'string'
                ? m.userKey === where.userKey
                : where.userKey.in.includes(m.userKey))) &&
            (!where?.status || m.status === where.status),
        ),
      ),
      findFirst: jest.fn(
        async ({ where }: any) =>
          memberships.find(
            (m) =>
              (typeof where.userKey === 'string'
                ? m.userKey === where.userKey
                : where.userKey.in.includes(m.userKey)) &&
              (!where.role || m.role === where.role) &&
              (!where.workspaceId || m.workspaceId === where.workspaceId) &&
              (!where.status || m.status === where.status || m.status !== MembershipStatus.REVOKED),
          ) ?? null,
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const key = where.userKey_workspaceId;
        const row = memberships.find(
          (m) => m.userKey === key.userKey && m.workspaceId === key.workspaceId,
        );
        if (row) return Object.assign(row, update);
        const created = { ...create, createdAt: create.createdAt ?? new Date() };
        memberships.push(created);
        return created;
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
      update: jest.fn(async ({ where, data }: any) => {
        const key = where.userKey_workspaceId;
        const row = memberships.find(
          (m) => m.userKey === key.userKey && m.workspaceId === key.workspaceId,
        );
        if (row) Object.assign(row, data);
        return row;
      }),
      delete: jest.fn(async ({ where }: any) => {
        const key = where.userKey_workspaceId;
        const index = memberships.findIndex(
          (m) => m.userKey === key.userKey && m.workspaceId === key.workspaceId,
        );
        if (index >= 0) memberships.splice(index, 1);
        return {};
      }),
    },
    personalAccessToken: { updateMany: jest.fn(async () => ({ count: 0 })) },
    workspaceInvitation: {
      findMany: jest.fn(async () => []),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    projectMember: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      update: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 0 })),
      delete: jest.fn(),
    },
    agentEvent: { updateMany: jest.fn(async () => ({ count: 0 })) },
    auditLog: { create: jest.fn(async () => ({})) },
    $queryRaw: jest.fn(async () => []),
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(),
  };
  // Keep root and transaction model clients distinct. A root-client write in
  // the fenced SSO operation must fail loudly instead of being accidentally
  // accepted by a mock that aliases both clients.
  const transactionClient: any = { ...prisma };
  for (const model of [
    'user',
    'workspace',
    'membership',
    'personalAccessToken',
    'workspaceInvitation',
    'projectMember',
    'agentEvent',
    'auditLog',
  ]) {
    transactionClient[model] = {};
    for (const [method, implementation] of Object.entries(prisma[model])) {
      transactionClient[model][method] = jest.fn((...args: any[]) =>
        (implementation as (...values: any[]) => unknown)(...args),
      );
    }
  }
  // PO-231 (3271-4): EVERY root-client write of every model is fatal, not a
  // chosen few: the fenced operation writes on the transaction client only.
  for (const model of Object.keys(transactionClient).filter((key) => !key.startsWith('$'))) {
    for (const method of Object.keys(prisma[model])) {
      if (!/^(create|update|upsert|delete)/.test(method)) continue;
      prisma[model][method] = jest.fn(() => {
        throw new Error(`root-client write: ${model}.${method}`);
      });
    }
  }
  transactionClient.$queryRaw = jest.fn(async () => []);
  withWorkspaceLockDouble(
    transactionClient,
    rowsFromList(() => workspaces),
  );
  transactionClient.$executeRaw = jest.fn(async () => 1);
  prisma.$transaction = jest.fn(async (fn: any) => {
    const result = await fn(transactionClient);
    committed = true;
    return result;
  });
  const config = {
    get: (key: string, fallback?: unknown) =>
      ({
        PROJECT_OPS_TENANCY_ENABLED: options.tenancy === false ? 'false' : 'true',
        PROJECT_OPS_ENTITLEMENTS_ENABLED: options.entitlements === true ? 'true' : 'false',
        UC_ENTITLEMENTS_URL: 'https://entitlements.fictional.example',
        DEFAULT_WORKSPACE_ID: 'ws-bootstrap',
      })[key] ?? fallback,
  } as unknown as ConfigService;
  const membership = new MembershipService(prisma, config);
  const usersService = { findByKeycloakId: jest.fn(), create: jest.fn() };
  const jwt = {
    sign: jest.fn(() => (committed ? 'late-token' : 'fenced-token')),
  } as unknown as JwtService;
  const auth = new AuthService(usersService as any, jwt, config, prisma, {} as any, membership);
  jest.spyOn(auth as any, 'resolveSsoAccess').mockResolvedValue({
    allowed: options.access?.allowed ?? true,
    role: UserRole.STAFF,
    workspaceRole: WorkspaceRole.MEMBER,
    reason: 'fixture',
    orgId: Object.prototype.hasOwnProperty.call(options.access ?? {}, 'orgId')
      ? ((options.access?.orgId as string | null | undefined) ?? null)
      : ORG,
    displayNameHint: null,
  });
  return { auth, jwt, prisma, transactionClient, users, memberships, workspaces };
}

describe('AuthService SSO lifecycle fence', () => {
  it('refuses a locked non-UUID org before creating the identity', async () => {
    const t = make('suspended');

    await expect(
      t.auth.validateKeycloakUser('sub-1', {
        email: 'new@fictional.example',
        email_verified: true,
      }),
    ).rejects.toBeInstanceOf(ProblemDocumentException);
    expect(t.prisma.user.create).not.toHaveBeenCalled();
    expect(t.prisma.user.updateMany).not.toHaveBeenCalled();
    expect(t.prisma.membership.upsert).not.toHaveBeenCalled();
    expect(t.jwt.sign).not.toHaveBeenCalled();
  });

  it('refuses a locked default workspace even when entitlement points elsewhere', async () => {
    const t = make('active', { entitlements: true });
    t.workspaces.push({
      id: 'ws-default-locked',
      slug: 'default-locked',
      displayName: 'Default',
      status: 'suspended',
    });
    t.users.push({
      id: 'local-1',
      email: 'member@fictional.example',
      keycloakId: 'sub-default-locked',
      isActive: true,
      tokenVersion: 0,
    });
    t.memberships.push({
      userKey: 'sub-default-locked',
      workspaceId: 'ws-default-locked',
      status: MembershipStatus.ACTIVE,
      isDefault: true,
    });
    t.prisma.workspace.findUnique.mockImplementation(
      async ({ where }: any) =>
        t.workspaces.find((w) => (where.id ? w.id === where.id : w.slug === where.slug)) ?? null,
    );

    await expect(
      t.auth.validateKeycloakUser(
        'sub-default-locked',
        { email: 'member@fictional.example', email_verified: true },
        'entitlement-bearer',
      ),
    ).rejects.toBeInstanceOf(ProblemDocumentException);
    expect(t.prisma.user.create).not.toHaveBeenCalled();
    expect(t.jwt.sign).not.toHaveBeenCalled();
  });

  it('refuses a locked bootstrap session target when tenancy is off', async () => {
    const t = make('active', { tenancy: false, access: { orgId: null } });
    const bootstrap = t.workspaces.find((w) => w.id === 'ws-bootstrap');
    bootstrap.status = 'archived';

    await expect(
      t.auth.validateKeycloakUser('sub-bootstrap-locked', {
        email: 'bootstrap@fictional.example',
        email_verified: true,
      }),
    ).rejects.toBeInstanceOf(ProblemDocumentException);
    expect(t.prisma.user.create).not.toHaveBeenCalled();
    expect(t.jwt.sign).not.toHaveBeenCalled();
  });

  it('keeps an existing active default ahead of a newly provisioned entitlement', async () => {
    const t = make('active', { entitlements: true });
    t.workspaces.push({
      id: 'ws-default',
      slug: 'default',
      displayName: 'Default',
      status: 'active',
    });
    t.users.push({
      id: 'member-1',
      email: 'member-default@fictional.example',
      keycloakId: 'sub-default',
      isActive: true,
      tokenVersion: 0,
    });
    t.memberships.push({
      userKey: 'sub-default',
      workspaceId: 'ws-default',
      status: MembershipStatus.ACTIVE,
      isDefault: true,
      createdAt: new Date('2026-01-01'),
    });

    const user = await t.auth.validateKeycloakUser(
      'sub-default',
      { email: 'member-default@fictional.example', email_verified: true },
      'entitlement-bearer',
    );

    expect((user as any).__fencedWorkspaceId).toBe('ws-default');
    // ONE statement locks the entitlement target AND the effective default.
    expect(lockBatches(t.transactionClient)).toEqual([['ws-acme', 'ws-default']]);
  });

  it('refuses an invitation-only first login when bootstrap is locked', async () => {
    const t = make('active', { entitlements: false, access: { allowed: false, orgId: null } });
    t.workspaces.find((workspace) => workspace.id === 'ws-bootstrap')!.status = 'suspended';
    t.workspaces.push({
      id: 'ws-invited',
      slug: 'invited',
      displayName: 'Invited',
      status: 'active',
    });
    t.prisma.workspaceInvitation.findMany.mockResolvedValue([
      { id: 'invite-1', workspaceId: 'ws-invited', createdAt: new Date('2026-01-01') },
    ]);

    await expect(
      t.auth.validateKeycloakUser('sub-invited-bootstrap', {
        email: 'invited-bootstrap@fictional.example',
        email_verified: true,
      }),
    ).rejects.toBeInstanceOf(ProblemDocumentException);
    expect(t.prisma.user.create).not.toHaveBeenCalled();
    expect(t.prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('uses createdAt order for active memberships without a default', async () => {
    const t = make('active', { entitlements: true });
    t.workspaces.push(
      { id: 'ws-older', slug: 'older', displayName: 'Older', status: 'active' },
      { id: 'ws-newer', slug: 'newer', displayName: 'Newer', status: 'active' },
    );
    t.users.push({
      id: 'member-2',
      email: 'member-order@fictional.example',
      keycloakId: 'sub-order',
      isActive: true,
      tokenVersion: 0,
    });
    t.memberships.push(
      {
        userKey: 'sub-order',
        workspaceId: 'ws-newer',
        status: MembershipStatus.ACTIVE,
        isDefault: false,
        createdAt: new Date('2026-01-02'),
      },
      {
        userKey: 'sub-order',
        workspaceId: 'ws-older',
        status: MembershipStatus.ACTIVE,
        isDefault: false,
        createdAt: new Date('2026-01-01'),
      },
    );

    const user = await t.auth.validateKeycloakUser(
      'sub-order',
      { email: 'member-order@fictional.example', email_verified: true },
      'entitlement-bearer',
    );

    expect((user as any).__fencedWorkspaceId).toBe('ws-older');
  });

  it('locks all invitation workspaces canonically before choosing the newest eligible one', async () => {
    const t = make('active', {
      entitlements: false,
      access: { allowed: false, orgId: null },
    });
    t.workspaces.push(
      { id: 'ws-a', slug: 'a', displayName: 'A', status: 'active' },
      { id: 'ws-z', slug: 'z', displayName: 'Z', status: 'active' },
    );
    const older = new Date('2026-12-05T00:00:00Z');
    const newer = new Date('2026-12-05T01:00:00Z');
    t.prisma.workspaceInvitation.findMany.mockResolvedValue([
      { id: 'invite-z', workspaceId: 'ws-z', createdAt: newer },
      { id: 'invite-a', workspaceId: 'ws-a', createdAt: older },
    ]);
    t.prisma.workspace.findUnique.mockImplementation(
      async ({ where }: any) =>
        t.workspaces.find((w) => (where.id ? w.id === where.id : w.slug === where.slug)) ?? null,
    );

    await t.auth.validateKeycloakUser('sub-invited', {
      email: 'invited@fictional.example',
      email_verified: true,
    });

    expect(lockBatches(t.transactionClient)).toEqual([['ws-a', 'ws-bootstrap', 'ws-z']]);
  });

  it('locks an existing identity workspace before re-keying it', async () => {
    const t = make('active');
    t.users.push({
      id: 'local-1',
      email: 'local@fictional.example',
      keycloakId: null,
      isActive: true,
      tokenVersion: 0,
    });
    t.memberships.push({
      userKey: 'local-1',
      workspaceId: 'ws-locked-other',
      status: MembershipStatus.ACTIVE,
    });
    t.workspaces.push({
      id: 'ws-locked-other',
      slug: 'locked-other',
      displayName: 'Other',
      status: 'archived',
    });

    await expect(
      t.auth.validateKeycloakUser('sub-2', {
        email: 'local@fictional.example',
        email_verified: true,
      }),
    ).rejects.toBeInstanceOf(ProblemDocumentException);
    expect(t.prisma.user.updateMany).not.toHaveBeenCalled();
    expect(t.transactionClient.user.updateMany).not.toHaveBeenCalled();
    expect(t.transactionClient.membership.update).not.toHaveBeenCalled();
  });

  it('keeps re-key mutations on the transaction client after the lifecycle lock', async () => {
    const t = make('active', { entitlements: false });
    t.users.push({
      id: 'local-rekey',
      email: 'local-rekey@fictional.example',
      keycloakId: null,
      isActive: true,
      tokenVersion: 0,
    });
    t.memberships.push({
      userKey: 'local-rekey',
      workspaceId: 'ws-acme',
      status: MembershipStatus.ACTIVE,
      isDefault: true,
      createdAt: new Date('2026-01-01'),
    });

    await t.auth.validateKeycloakUser('sub-rekey', {
      email: 'local-rekey@fictional.example',
      email_verified: true,
    });

    expectWritesUnderLock(t.transactionClient, [
      ['user', 'updateMany', ['ws-acme']],
      ['personalAccessToken', 'updateMany', ['ws-acme']],
      ['workspaceInvitation', 'updateMany', ['ws-acme']],
      ['membership', 'update', ['ws-acme']],
      ['projectMember', 'updateMany', ['ws-acme']],
      ['agentEvent', 'updateMany', ['ws-acme']],
      ['auditLog', 'create', ['ws-acme']],
    ]);
    expect(t.prisma.user.updateMany).not.toHaveBeenCalled();
    expect(t.prisma.membership.update).not.toHaveBeenCalled();
  });

  it('3271-4: a merge-collision re-key writes every membership and project row under the one locked batch', async () => {
    const t = make('active', { entitlements: false });
    t.workspaces.push({ id: 'ws-merge', slug: 'merge', displayName: 'Merge', status: 'active' });
    t.users.push({
      id: 'local-merge',
      email: 'local-merge@fictional.example',
      keycloakId: null,
      isActive: true,
      tokenVersion: 0,
    });
    const at = new Date('2026-01-01');
    t.memberships.push(
      {
        userKey: 'local-merge',
        workspaceId: 'ws-acme',
        status: MembershipStatus.ACTIVE,
        role: WorkspaceRole.MEMBER,
        isDefault: true,
        createdAt: at,
      },
      {
        userKey: 'local-merge',
        workspaceId: 'ws-merge',
        status: MembershipStatus.ACTIVE,
        role: WorkspaceRole.ADMIN,
        isDefault: false,
        createdAt: at,
      },
      // Already under the new subject: the re-key MERGES into it (update + delete).
      {
        userKey: 'sub-merge',
        workspaceId: 'ws-merge',
        status: MembershipStatus.ACTIVE,
        role: WorkspaceRole.MEMBER,
        isDefault: false,
        createdAt: at,
      },
    );
    const projects: Record<string, any[]> = {
      'ws-acme': [
        {
          projectId: 'p-move',
          userKey: 'local-merge',
          role: 'PROJECT_CONTRIBUTOR',
          workspaceId: 'ws-acme',
        },
      ],
      'ws-merge': [
        {
          projectId: 'p-merge',
          userKey: 'local-merge',
          role: 'PROJECT_MANAGER',
          workspaceId: 'ws-merge',
        },
      ],
    };
    t.transactionClient.projectMember.findMany.mockImplementation(async ({ where }: any) =>
      where.userKey === 'local-merge' ? (projects[where.workspaceId] ?? []) : [],
    );
    t.transactionClient.projectMember.findUnique.mockImplementation(async ({ where }: any) =>
      where.projectId_userKey.projectId === 'p-merge' &&
      where.projectId_userKey.userKey === 'sub-merge'
        ? {
            projectId: 'p-merge',
            userKey: 'sub-merge',
            role: 'PROJECT_VIEWER',
            workspaceId: 'ws-merge',
          }
        : null,
    );
    t.transactionClient.projectMember.update.mockResolvedValue({});
    t.transactionClient.projectMember.delete.mockResolvedValue({});

    await t.auth.validateKeycloakUser('sub-merge', {
      email: 'local-merge@fictional.example',
      email_verified: true,
    });

    // ONE lock statement, both identity workspaces, primary-key order.
    expect(lockBatches(t.transactionClient)).toEqual([['ws-acme', 'ws-merge']]);
    const both = ['ws-acme', 'ws-merge'];
    expectWritesUnderLock(t.transactionClient, [
      ['user', 'updateMany', both],
      ['workspaceInvitation', 'updateMany', both],
      ['membership', 'update', both],
      ['membership', 'delete', both],
      ['projectMember', 'update', both],
      ['projectMember', 'delete', both],
      ['projectMember', 'updateMany', both],
      ['agentEvent', 'updateMany', both],
      ['auditLog', 'create', both],
    ]);
    // The collision really merged: the project role was raised, then the old row dropped.
    expect(t.transactionClient.projectMember.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { role: 'PROJECT_MANAGER' } }),
    );
    expect(t.memberships.filter((m) => m.userKey === 'local-merge')).toEqual([]);
  });

  it('3271-4: a first entitled login creates the absent org workspace and writes only into the row it holds', async () => {
    const t = make('active');
    t.workspaces.splice(
      t.workspaces.findIndex((w) => w.id === 'ws-acme'),
      1,
    );

    const user = await t.auth.validateKeycloakUser('sub-create', {
      email: 'create@fictional.example',
      email_verified: true,
    });

    // Nothing existing to decide on: the plan is empty and no row is locked.
    // The new row is held by its own INSERT (invisible to a suspend until
    // commit; a concurrent creator waits on the slug key or gets P2002 and
    // restarts), and the membership goes only into that adopted row.
    expect(lockBatches(t.transactionClient)).toEqual([]);
    expect(t.transactionClient.workspace.create).toHaveBeenCalledTimes(1);
    expect(t.transactionClient.workspace.create.mock.calls[0][0].data).toMatchObject({
      slug: SLUG,
      status: 'active',
    });
    const createdOrder = t.transactionClient.workspace.create.mock.invocationCallOrder[0];
    expect(createdOrder).toBeLessThan(
      t.transactionClient.membership.upsert.mock.invocationCallOrder[0],
    );
    const created = t.workspaces.find((w) => w.slug === SLUG);
    expect((user as any).__fencedWorkspaceId).toBe(created.id);
  });

  it('locks before placeholder rename and owner reconciliation writes', async () => {
    const t = make('active', { entitlements: true });
    t.users.push({
      id: 'owner-reconcile',
      email: 'owner-reconcile@fictional.example',
      keycloakId: 'sub-owner-reconcile',
      isActive: true,
      tokenVersion: 0,
    });
    t.memberships.push({
      userKey: 'sub-owner-reconcile',
      workspaceId: 'ws-acme',
      status: MembershipStatus.ACTIVE,
      role: WorkspaceRole.OWNER,
      isDefault: true,
      createdAt: new Date('2026-01-01'),
    });

    await t.auth.validateKeycloakUser(
      'sub-owner-reconcile',
      {
        email: 'owner-reconcile@fictional.example',
        email_verified: true,
        organization: 'Renamed Fixture Workspace',
      },
      'entitlement-bearer',
    );

    expectWritesUnderLock(t.transactionClient, [
      ['workspace', 'updateMany', ['ws-acme']],
      ['membership', 'upsert', ['ws-acme']],
      ['membership', 'updateMany', ['ws-acme']],
    ]);
    expect(t.prisma.workspace.updateMany).not.toHaveBeenCalled();
    expect(t.prisma.membership.updateMany).not.toHaveBeenCalled();
  });

  it('defers SSO signing until after the identity transaction commits', async () => {
    const t = make('active');
    const user = await t.auth.validateKeycloakUser('sub-3', {
      email: 'member@fictional.example',
      email_verified: true,
    });

    expect(t.jwt.sign).not.toHaveBeenCalled();
    expect((user as any).__fencedWorkspaceId).toBe('ws-acme');
  });

  it('takes a fresh workspace fence when the SSO session is issued', async () => {
    const t = make('active');
    const user = await t.auth.validateKeycloakUser('sub-4', {
      email: 'member2@fictional.example',
      email_verified: true,
    });

    const result = await t.auth.generateTokenForUser(user);

    expect(result.access_token).toBe('late-token');
    expect(t.jwt.sign).toHaveBeenCalledTimes(1);
  });

  it('fetches the fresh role before taking the lifecycle lock', async () => {
    const t = make('active', { entitlements: true });
    t.users.push({
      id: 'owner-1',
      email: 'owner@fictional.example',
      keycloakId: 'sub-owner',
      isActive: true,
      tokenVersion: 0,
    });
    t.memberships.push({
      userKey: 'sub-owner',
      workspaceId: 'ws-acme',
      status: MembershipStatus.ACTIVE,
      role: WorkspaceRole.OWNER,
      isDefault: true,
    });
    const order: string[] = [];
    jest.spyOn(t.auth as any, 'freshWorkspaceRole').mockImplementation(async () => {
      order.push('fresh-role');
      return WorkspaceRole.MEMBER;
    });
    const lockAnswer = t.transactionClient.$queryRaw.getMockImplementation();
    t.transactionClient.$queryRaw.mockImplementation(async (...args: any[]) => {
      order.push('lifecycle-lock');
      return lockAnswer(...args);
    });

    await t.auth.validateKeycloakUser(
      'sub-owner',
      { email: 'owner@fictional.example', email_verified: true },
      'entitlement-bearer',
    );

    expect(order.indexOf('fresh-role')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('fresh-role')).toBeLessThan(order.indexOf('lifecycle-lock'));
  });

  it('refuses if the workspace is suspended after identity commit', async () => {
    const t = make('active');
    const user = await t.auth.validateKeycloakUser('sub-6', {
      email: 'member4@fictional.example',
      email_verified: true,
    });
    // Committed between the identity transaction and the session fence.
    t.workspaces.find((w) => w.id === 'ws-acme')!.status = 'suspended';

    await expect(t.auth.generateTokenForUser(user)).rejects.toBeInstanceOf(
      ProblemDocumentException,
    );
    expect(t.jwt.sign).not.toHaveBeenCalled();
  });

  it('takes the lifecycle lock before the transaction user write', async () => {
    const t = make('active');

    await t.auth.validateKeycloakUser('sub-5', {
      email: 'member3@fictional.example',
      email_verified: true,
    });

    expect(t.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(t.transactionClient.$queryRaw).toHaveBeenCalled();
    expect(t.transactionClient.user.create).toHaveBeenCalledTimes(1);
    expect(t.transactionClient.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      t.transactionClient.user.create.mock.invocationCallOrder[0],
    );
    expectWritesUnderLock(t.transactionClient, [
      ['user', 'create', ['ws-acme']],
      ['membership', 'upsert', ['ws-acme']],
    ]);
    expect(t.transactionClient.workspace.create).not.toHaveBeenCalled();
    expect(t.prisma.user.create).not.toHaveBeenCalled();
  });
});
