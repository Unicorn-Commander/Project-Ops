import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { Prisma, PrismaClient, User } from '@prisma/client';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
export const suite = adminUrl && appUrl ? describe : describe.skip;
export const roles = ['owner', 'app'] as const;

/** Real services, transactions and policies; only this run's random fixtures are removed. */
export function workspaceFixture(role: (typeof roles)[number]) {
  const fx = {} as {
    admin: PrismaClient;
    prisma: PrismaService;
    workspace: WorkspaceContextService;
    config: ConfigService;
    user: User;
    wsA: string;
    wsB: string;
    queries: string[];
    beforeWrite?: (params: Prisma.MiddlewareParams) => Promise<void>;
  };
  const originalUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    fx.admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    process.env.DATABASE_URL = role === 'owner' ? adminUrl! : appUrl!;
    fx.prisma = new PrismaService();
    fx.prisma.$use(async (params, next) => {
      if (params.action === 'update' || params.action === 'delete') await fx.beforeWrite?.(params);
      return next(params);
    });
    await fx.prisma.$connect();
    fx.queries = [];
    fx.prisma.$on('query' as never, (event: { query: string }) => fx.queries.push(event.query));
    const [actual] = await fx.prisma.$queryRaw<
      { rolsuper: boolean; rolbypassrls: boolean; current_user: string }[]
    >`SELECT rolsuper, rolbypassrls, current_user FROM pg_roles WHERE rolname = current_user`;
    expect(actual.rolsuper || actual.rolbypassrls).toBe(role === 'owner');
    if (role === 'app') expect(actual.current_user).toBe('project_ops_app');
    const tables = await fx.admin.$queryRaw<
      { relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      SELECT relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname IN ('automation_rules', 'custom_field_definitions')`;
    expect(tables).toHaveLength(2);
    for (const table of tables) {
      expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    }
    fx.config = new ConfigService({
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      AUTOMATION_MAX_DEPTH: '1',
    });
    fx.workspace = new WorkspaceContextService(
      fx.config,
      fx.prisma,
      new MembershipService(fx.prisma, fx.config),
    );
  });

  beforeEach(async () => {
    fx.wsA = randomUUID();
    fx.wsB = randomUUID();
    for (const id of [fx.wsA, fx.wsB]) {
      await fx.admin.workspace.create({ data: { id, slug: id, displayName: 'Example workspace' } });
    }
    const id = randomUUID();
    fx.user = await fx.admin.user.create({
      data: {
        id,
        email: `${id}@example.com`,
        username: id,
        firstName: 'Alex',
        lastName: 'Example',
        keycloakId: id,
        role: 'MANAGER',
      },
    });
    await fx.admin.membership.create({
      data: { workspaceId: fx.wsA, userKey: id, role: 'MANAGER', isDefault: true },
    });
    fx.queries.length = 0;
  });

  afterEach(async () => {
    fx.beforeWrite = undefined;
    jest.restoreAllMocks();
    const where = { workspaceId: { in: [fx.wsA, fx.wsB] } };
    await fx.admin.automationRule.deleteMany({ where });
    await fx.admin.customFieldDefinition.deleteMany({ where });
    await fx.admin.workspace.deleteMany({ where: { id: { in: [fx.wsA, fx.wsB] } } });
    if (fx.user) await fx.admin.user.delete({ where: { id: fx.user.id } });
  });

  afterAll(async () => {
    await fx.prisma?.$disconnect();
    await fx.admin?.$disconnect();
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  });
  return fx;
}
