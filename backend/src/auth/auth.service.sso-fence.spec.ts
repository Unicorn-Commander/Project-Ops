import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { MembershipStatus, UserRole, WorkspaceRole } from '@prisma/client';
import { ProblemDocumentException } from '../common/http/problem-document';
import { MembershipService } from '../common/workspace/membership.service';
import { AuthService } from './auth.service';

const ORG = 'Acme Corp!';
const SLUG = 'org-acme-corp';

function make(status = 'active') {
  const users: any[] = [];
  const memberships: any[] = [];
  const workspaces: any[] = [{ id: 'ws-acme', slug: SLUG, displayName: 'New workspace', status }];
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
        memberships.filter((m) => !where || !where.userKey || m.userKey === where.userKey),
      ),
      findFirst: jest.fn(
        async ({ where }: any) =>
          memberships.find(
            (m) =>
              m.userKey === where.userKey &&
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
        memberships.push(create);
        return create;
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
      update: jest.fn(),
      delete: jest.fn(),
    },
    personalAccessToken: { updateMany: jest.fn(async () => ({ count: 0 })) },
    workspaceInvitation: { findMany: jest.fn(async () => []) },
    $queryRaw: jest.fn(async () => []),
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async (fn: any) => {
      const result = await fn(prisma);
      committed = true;
      return result;
    }),
  };
  const config = {
    get: (key: string, fallback?: unknown) =>
      ({ PROJECT_OPS_TENANCY_ENABLED: 'true', DEFAULT_WORKSPACE_ID: 'ws-bootstrap' })[key] ??
      fallback,
  } as unknown as ConfigService;
  const membership = new MembershipService(prisma, config);
  const usersService = { findByKeycloakId: jest.fn(), create: jest.fn() };
  const jwt = {
    sign: jest.fn(() => (committed ? 'late-token' : 'fenced-token')),
  } as unknown as JwtService;
  const auth = new AuthService(usersService as any, jwt, config, prisma, {} as any, membership);
  jest.spyOn(auth as any, 'resolveSsoAccess').mockResolvedValue({
    allowed: true,
    role: UserRole.STAFF,
    workspaceRole: WorkspaceRole.MEMBER,
    reason: 'fixture',
    orgId: ORG,
    displayNameHint: null,
  });
  return { auth, jwt, prisma, users, memberships };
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
    t.prisma.workspace.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 'ws-locked-other'
        ? { id: 'ws-locked-other', status: 'archived' }
        : where.slug === SLUG
          ? { id: 'ws-acme', slug: SLUG, displayName: 'New workspace', status: 'active' }
          : null,
    );

    await expect(
      t.auth.validateKeycloakUser('sub-2', {
        email: 'local@fictional.example',
        email_verified: true,
      }),
    ).rejects.toBeInstanceOf(ProblemDocumentException);
    expect(t.prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('signs the SSO session while the transaction is still uncommitted', async () => {
    const t = make('active');
    const user = await t.auth.validateKeycloakUser('sub-3', {
      email: 'member@fictional.example',
      email_verified: true,
    });

    expect(t.jwt.sign).toHaveBeenCalledTimes(1);
    expect((user as any).__fencedToken).toBe('fenced-token');
    expect((user as any).__fencedToken).not.toBe('late-token');
  });

  it('reuses the fenced session after commit instead of signing outside the fence', async () => {
    const t = make('active');
    const user = await t.auth.validateKeycloakUser('sub-4', {
      email: 'member2@fictional.example',
      email_verified: true,
    });

    const result = await t.auth.generateTokenForUser(user);

    expect(result.access_token).toBe('fenced-token');
    expect(t.jwt.sign).toHaveBeenCalledTimes(1);
  });

  it('takes the lifecycle lock before the transaction user write', async () => {
    const t = make('active');

    await t.auth.validateKeycloakUser('sub-5', {
      email: 'member3@fictional.example',
      email_verified: true,
    });

    expect(t.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(t.prisma.$queryRaw).toHaveBeenCalled();
    expect(t.prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      t.prisma.user.create.mock.invocationCallOrder[0],
    );
  });
});
