import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaClient, User, UserRole, WorkspaceRole } from '@prisma/client';
import { AuditService } from '../../../src/audit/audit.service';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { ProjectOpsTools } from '../../../src/mcp/mcp.tools';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { ProjectsService } from '../../../src/projects/projects.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;
const DOMAIN = '@assignee-membership.example.com';

/**
 * AUD-PO-3 (rest): a user id from ANOTHER workspace is refused as assignee on
 * every project/task write path that was still open (MCP create/update
 * project and task, REST project create/update/assign), against PostgreSQL
 * as the non-bypass application role. A same-workspace member is accepted;
 * with tenancy off the membership half is skipped (unchanged behaviour).
 */
suite('AUD-PO-3 assignee membership, real PostgreSQL', () => {
  let admin: PrismaClient;
  let prisma: PrismaService;
  const createdWorkspaceIds: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;

  function build(tenancy: 'true' | 'false') {
    const config = new ConfigService({
      PROJECT_OPS_TENANCY_ENABLED: tenancy,
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    });
    const membership = new MembershipService(prisma, config);
    const workspace = new WorkspaceContextService(config, prisma, membership);
    const audit = new AuditService(prisma, workspace);
    const events = { emit: jest.fn() } as any;
    const projects = new ProjectsService(prisma, audit, workspace, events, undefined, membership);
    const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined } as any;
    const toolsFor = (workspaceId: string) =>
      new ProjectOpsTools(
        prisma,
        {} as any,
        quiet,
        projects,
        undefined,
        undefined,
        null,
        workspace,
        events,
        undefined,
        undefined,
        workspaceId,
      );
    return { projects, toolsFor };
  }

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();
    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();
    const roles = await prisma.$queryRaw<
      Array<{ rolbypassrls: boolean; rolsuper: boolean }>
    >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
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
    await prisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  async function makeWorkspace() {
    const workspace = await admin.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Assignee fixture' },
    });
    createdWorkspaceIds.push(workspace.id);
    return workspace.id;
  }

  async function makeUser(workspaceId: string, name: string, workspaceRole: WorkspaceRole) {
    const address = `${name}-${randomUUID()}${DOMAIN}`;
    const user = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Synthetic',
        lastName: name,
        keycloakId: randomUUID(),
        role: workspaceRole === WorkspaceRole.OWNER ? UserRole.ADMIN : UserRole.STAFF,
      },
    });
    await admin.membership.create({
      data: { userKey: user.keycloakId!, workspaceId, role: workspaceRole, status: 'ACTIVE' },
    });
    return user;
  }

  async function fixture() {
    const ws = await makeWorkspace();
    const otherWs = await makeWorkspace();
    const owner = await makeUser(ws, 'owner', WorkspaceRole.OWNER);
    const member = await makeUser(ws, 'member', WorkspaceRole.MEMBER);
    const foreign = await makeUser(otherWs, 'foreign', WorkspaceRole.MEMBER);
    const project = await admin.project.create({
      data: {
        workspaceId: ws,
        projectNumber: randomUUID(),
        title: 'Assignee project',
        clientName: 'Synthetic client',
        createdById: owner.id,
        assignedToId: owner.id,
      },
    });
    const task = await admin.task.create({
      data: {
        workspaceId: ws,
        projectId: project.id,
        title: 'Assignee task',
        createdById: owner.id,
        assignedToId: owner.id,
      },
    });
    return { ws, owner, member, foreign, project, task };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Built = ReturnType<typeof build>;

  /** Every path of this item: name, the write with `assignee`, and a read-back. */
  const paths: Array<{
    name: string;
    write: (b: Built, f: Fixture, assignee: User) => Promise<{ id: string; kind: 'p' | 't' }>;
  }> = [
    {
      name: 'MCP create_project',
      write: async (b, f, a) => {
        const r: any = await b.toolsFor(f.ws).createProject(f.owner, {
          title: `Made ${randomUUID()}`,
          clientName: 'Synthetic client',
          assignedToId: a.id,
        });
        return { id: r.id ?? r.project?.id, kind: 'p' };
      },
    },
    {
      name: 'MCP update_project',
      write: async (b, f, a) => {
        await b.toolsFor(f.ws).updateProject(f.owner, { id: f.project.id, assignedToId: a.id });
        return { id: f.project.id, kind: 'p' };
      },
    },
    {
      name: 'MCP create_task',
      write: async (b, f, a) => {
        const r: any = await b.toolsFor(f.ws).createTask(f.owner, {
          projectId: f.project.id,
          title: `Made ${randomUUID()}`,
          assignedToId: a.id,
        });
        return { id: r.id ?? r.task?.id, kind: 't' };
      },
    },
    {
      name: 'MCP update_task',
      write: async (b, f, a) => {
        await b.toolsFor(f.ws).updateTask(f.owner, { taskId: f.task.id, assignedToId: a.id });
        return { id: f.task.id, kind: 't' };
      },
    },
    {
      name: 'REST POST /projects (ProjectsService.create)',
      write: async (b, f, a) => {
        const r = await b.projects.create(f.ws, f.owner, {
          title: `Made ${randomUUID()}`,
          clientName: 'Synthetic client',
          assignedToId: a.id,
        } as any);
        return { id: r.id, kind: 'p' };
      },
    },
    {
      name: 'REST PATCH /projects/:id (ProjectsService.update)',
      write: async (b, f, a) => {
        await b.projects.update(f.ws, f.owner, f.project.id, { assignedToId: a.id } as any);
        return { id: f.project.id, kind: 'p' };
      },
    },
    {
      name: 'REST PATCH /projects/:id/assign (ProjectsService.assignProject)',
      write: async (b, f, a) => {
        await b.projects.assignProject(f.ws, f.owner, f.project.id, { assignedToId: a.id });
        return { id: f.project.id, kind: 'p' };
      },
    },
  ];

  const assigneeOf = async (row: { id: string; kind: 'p' | 't' }) =>
    row.kind === 'p'
      ? (await admin.project.findUnique({ where: { id: row.id } }))?.assignedToId
      : (await admin.task.findUnique({ where: { id: row.id } }))?.assignedToId;

  const foreignRows = async (f: Fixture) =>
    (await admin.project.count({ where: { assignedToId: f.foreign.id } })) +
    (await admin.task.count({ where: { assignedToId: f.foreign.id } }));

  describe.each(paths)('$name', ({ write }) => {
    it('refuses a user from another workspace and writes nothing', async () => {
      const f = await fixture();
      await expect(write(build('true'), f, f.foreign)).rejects.toThrow(
        `User with ID ${f.foreign.id} not found`,
      );
      expect(await foreignRows(f)).toBe(0);
    });

    it('accepts a member of the same workspace', async () => {
      const f = await fixture();
      const row = await write(build('true'), f, f.member);
      expect(await assigneeOf(row)).toBe(f.member.id);
    });

    it('tenancy off: the membership check is skipped (unchanged)', async () => {
      const f = await fixture();
      const row = await write(build('false'), f, f.foreign);
      expect(await assigneeOf(row)).toBe(f.foreign.id);
    });
  });

  it('re-sending the stored assignee is not re-checked (member since removed)', async () => {
    const f = await fixture();
    const b = build('true');
    await admin.project.update({
      where: { id: f.project.id },
      data: { assignedToId: f.member.id },
    });
    await admin.task.update({ where: { id: f.task.id }, data: { assignedToId: f.member.id } });
    await admin.membership.deleteMany({ where: { userKey: f.member.keycloakId! } });
    await b.projects.assignProject(f.ws, f.owner, f.project.id, { assignedToId: f.member.id });
    await b.toolsFor(f.ws).updateProject(f.owner, { id: f.project.id, assignedToId: f.member.id });
    await b.toolsFor(f.ws).updateTask(f.owner, { taskId: f.task.id, assignedToId: f.member.id });
    expect(await assigneeOf({ id: f.project.id, kind: 'p' })).toBe(f.member.id);
  });
});
