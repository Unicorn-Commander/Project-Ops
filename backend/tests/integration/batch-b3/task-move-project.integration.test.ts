import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient, UserRole, WorkspaceRole } from '@prisma/client';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { TasksService } from '../../../src/tasks/tasks.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;
const DOMAIN = '@task-move-project.example.com';

/**
 * PO-MASS-1: PATCH /tasks/:id with a projectId must name a project of the
 * caller's workspace. A foreign workspace's project id is refused with the
 * same 404 as an id that does not exist, and the task row is unchanged.
 * Tenancy ON runs as the non-bypass application role; tenancy OFF runs on
 * the owner connection, where RLS is inert and the app check is the fence.
 */
suite('PO-MASS-1 task update cannot move a task into another workspace', () => {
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
    return new TasksService(prisma, workspace, { sendEmail: jest.fn() } as any, config, {
      emit: jest.fn(),
    } as any);
  }

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();
    process.env.DATABASE_URL = appUrl!;
    appPrisma = new PrismaService();
    await appPrisma.$connect();
    const roles = await appPrisma.$queryRaw<
      Array<{ rolbypassrls: boolean; rolsuper: boolean }>
    >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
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
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Task move fixture' },
    });
    createdWorkspaceIds.push(workspace.id);
    return workspace.id;
  }

  async function makeMember(name: string, workspaceId: string) {
    const address = `${name}-${randomUUID()}${DOMAIN}`;
    const user = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Synthetic',
        lastName: name,
        keycloakId: randomUUID(),
        role: UserRole.STAFF,
      },
    });
    await admin.membership.create({
      data: {
        userKey: user.keycloakId!,
        workspaceId,
        role: WorkspaceRole.MEMBER,
        status: 'ACTIVE',
      },
    });
    return user;
  }

  async function makeProject(workspaceId: string, createdById: string, title: string) {
    return admin.project.create({
      data: {
        workspaceId,
        projectNumber: randomUUID(),
        title,
        clientName: 'Synthetic client',
        createdById,
      },
    });
  }

  async function fixture() {
    const callerWs = await makeWorkspace();
    const victimWs = await makeWorkspace();
    const caller = await makeMember('caller', callerWs);
    const victim = await makeMember('victim', victimWs);
    const home = await makeProject(callerWs, caller.id, 'Caller project');
    const sibling = await makeProject(callerWs, caller.id, 'Caller sibling');
    const foreign = await makeProject(victimWs, victim.id, 'Victim project');
    const task = await admin.task.create({
      data: {
        workspaceId: callerWs,
        projectId: home.id,
        title: 'Caller task',
        createdById: caller.id,
      },
    });
    return { callerWs, caller, home, sibling, foreign, task };
  }

  const reason = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: unknown) => (e instanceof NotFoundException ? `404 ${e.message}` : String(e)),
    );

  for (const tenancy of ['true', 'false'] as const) {
    it(`tenancy ${tenancy === 'true' ? 'ON' : 'OFF'}: a foreign project id is a 404 and the row is unchanged`, async () => {
      const f = await fixture();
      const tasks =
        tenancy === 'true' ? build(appPrisma, 'true') : build(ownerPrisma, 'false', f.callerWs);
      const missing = randomUUID();

      const foreign = await reason(
        tasks.update(f.callerWs, f.caller, f.task.id, { projectId: f.foreign.id }, UserRole.STAFF),
      );
      const absent = await reason(
        tasks.update(f.callerWs, f.caller, f.task.id, { projectId: missing }, UserRole.STAFF),
      );
      // Same refusal shape for a foreign project and one that does not exist.
      expect(foreign).toBe(`404 Project with ID ${f.foreign.id} not found`);
      expect(absent).toBe(`404 Project with ID ${missing} not found`);

      const row = await admin.task.findUniqueOrThrow({ where: { id: f.task.id } });
      expect(row.projectId).toBe(f.home.id);
      expect(row.workspaceId).toBe(f.callerWs);
      expect(row.updatedAt.getTime()).toBe(f.task.updatedAt.getTime());

      // A move inside the caller's own workspace still works.
      const moved = await tasks.update(
        f.callerWs,
        f.caller,
        f.task.id,
        { projectId: f.sibling.id },
        UserRole.STAFF,
      );
      expect(moved.projectId).toBe(f.sibling.id);
    });
  }
});
