import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaClient, UserRole, WorkspaceRole } from '@prisma/client';
import { AuditService } from '../../../src/audit/audit.service';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { ProjectsService } from '../../../src/projects/projects.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;
const DOMAIN = '@clone-source-read.example.com';

/**
 * F87: ProjectsService.clone() decides for itself whether the caller may read
 * the SOURCE workspace, with tenancy ON and OFF, against real PostgreSQL.
 * The OFF half runs on the owner connection (the deployment shape with the
 * flag off, where RLS is inert and the app check is the only fence).
 */
suite('F87 clone source read check, real PostgreSQL', () => {
  let admin: PrismaClient;
  let appPrisma: PrismaService;
  let ownerPrisma: PrismaService;
  const createdWorkspaceIds: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;

  function build(prisma: PrismaService, tenancy: 'true' | 'false', defaultWorkspaceId?: string) {
    const config = new ConfigService({
      PROJECT_OPS_TENANCY_ENABLED: tenancy,
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
      ...(defaultWorkspaceId ? { DEFAULT_WORKSPACE_ID: defaultWorkspaceId } : {}),
    });
    const membership = new MembershipService(prisma, config);
    const workspace = new WorkspaceContextService(config, prisma, membership);
    const audit = new AuditService(prisma, workspace);
    return new ProjectsService(
      prisma,
      audit,
      workspace,
      { emit: jest.fn() } as any,
      undefined,
      membership,
    );
  }

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();
    process.env.DATABASE_URL = appUrl!;
    appPrisma = new PrismaService();
    await appPrisma.$connect();
    process.env.DATABASE_URL = adminUrl!;
    ownerPrisma = new PrismaService();
    await ownerPrisma.$connect();
  });

  afterAll(async () => {
    if (createdWorkspaceIds.length > 0) {
      const where = { workspaceId: { in: createdWorkspaceIds } };
      await admin.auditLog.deleteMany({ where });
      await admin.task.deleteMany({ where });
      await admin.project.deleteMany({ where });
      await admin.membership.deleteMany({ where });
      await admin.workspace.deleteMany({ where: { id: { in: createdWorkspaceIds } } });
    }
    await admin?.user.deleteMany({ where: { email: { endsWith: DOMAIN, mode: 'insensitive' } } });
    await appPrisma?.$disconnect();
    await ownerPrisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  async function makeWorkspace() {
    const workspace = await admin.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Clone fixture' },
    });
    createdWorkspaceIds.push(workspace.id);
    return workspace.id;
  }

  async function makeUser(name: string, workspaceId?: string) {
    const address = `${name}-${randomUUID()}${DOMAIN}`;
    const user = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Synthetic',
        lastName: name,
        keycloakId: randomUUID(),
        role: UserRole.ADMIN,
      },
    });
    if (workspaceId) {
      await admin.membership.create({
        data: {
          userKey: user.keycloakId!,
          workspaceId,
          role: WorkspaceRole.OWNER,
          status: 'ACTIVE',
        },
      });
    }
    return user;
  }

  async function fixture() {
    const victimWs = await makeWorkspace();
    const callerWs = await makeWorkspace();
    const victim = await makeUser('victim', victimWs);
    const caller = await makeUser('caller', callerWs);
    const secret = await admin.project.create({
      data: {
        workspaceId: victimWs,
        projectNumber: randomUUID(),
        title: 'Victim roadmap',
        clientName: 'Synthetic client',
        createdById: victim.id,
      },
    });
    const own = await admin.project.create({
      data: {
        workspaceId: callerWs,
        projectNumber: randomUUID(),
        title: 'Caller roadmap',
        clientName: 'Synthetic client',
        createdById: caller.id,
      },
    });
    return { victimWs, callerWs, victim, caller, secret, own };
  }

  /** Copies of the victim project that landed in the caller's workspace. */
  const copies = (workspaceId: string) =>
    admin.project.count({ where: { workspaceId, title: { contains: 'Victim roadmap' } } });

  it('tenancy ON: a non-member of the source workspace is refused, nothing is copied', async () => {
    const f = await fixture();
    const projects = build(appPrisma, 'true');
    await expect(
      projects.clone(f.caller, f.secret.id, { targetWorkspaceId: f.callerWs }, f.victimWs),
    ).rejects.toThrow('Not a member of the requested workspace.');
    expect(await copies(f.callerWs)).toBe(0);
  });

  it('tenancy ON: a member clones a project of their own workspace', async () => {
    const f = await fixture();
    const result = await build(appPrisma, 'true').clone(f.caller, f.own.id, {}, f.callerWs);
    const row = await admin.project.findUnique({ where: { id: result.project.id } });
    expect(row?.workspaceId).toBe(f.callerWs);
  });

  it('tenancy OFF: a caller-chosen source workspace is refused, nothing is copied', async () => {
    const f = await fixture();
    // The caller's own workspace is the configured default; the request names
    // the victim workspace. On main the id alone selected the tenant filter.
    const projects = build(ownerPrisma, 'false', f.callerWs);
    await admin.membership.deleteMany({ where: { userKey: f.caller.keycloakId! } });
    await expect(
      projects.clone(f.caller, f.secret.id, { targetWorkspaceId: f.callerWs }, f.victimWs),
    ).rejects.toThrow('Not a member of the requested workspace.');
    expect(await copies(f.callerWs)).toBe(0);
  });

  it('tenancy OFF: the default workspace still clones with no membership row', async () => {
    const f = await fixture();
    const projects = build(ownerPrisma, 'false', f.callerWs);
    await admin.membership.deleteMany({ where: { userKey: f.caller.keycloakId! } });
    const result = await projects.clone(f.caller, f.own.id, {}, f.callerWs);
    const row = await admin.project.findUnique({ where: { id: result.project.id } });
    expect(row?.workspaceId).toBe(f.callerWs);
  });
});
