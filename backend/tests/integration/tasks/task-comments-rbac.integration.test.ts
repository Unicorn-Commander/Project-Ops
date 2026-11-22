import { randomUUID } from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { PrismaClient, User, UserRole, WorkspaceRole } from '@prisma/client';
import request from 'supertest';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { UsersService } from '../../../src/users/users.service';
import { AuthService } from '../../../src/auth/auth.service';
import { JwtStrategy } from '../../../src/auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../../src/auth/guards/jwt-auth.guard';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceMembershipGuard } from '../../../src/common/workspace/workspace-membership.guard';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { RolesGuard } from '../../../src/common/guards/roles.guard';
import { TasksController } from '../../../src/tasks/tasks.controller';
import { TasksService } from '../../../src/tasks/tasks.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;

suite('task comments RBAC: real HTTP/PostgreSQL', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let prisma: PrismaService;
  let jwt: JwtService;
  const createdWorkspaceIds: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const email = (name: string) => `${name}-${randomUUID()}@task-comments-rbac.example.com`;

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();

    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();

    const config = new ConfigService({
      JWT_SECRET: 'task-comments-rbac-test-secret',
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    });
    const membership = new MembershipService(prisma, config);
    const users = new UsersService(prisma);
    jwt = new JwtService({ secret: 'task-comments-rbac-test-secret' });
    const auth = new AuthService(
      users,
      jwt,
      config,
      prisma,
      { sendEmail: jest.fn() } as any,
      membership,
    );
    const workspace = new WorkspaceContextService(config, prisma, membership);
    const events = { emit: jest.fn() } as any;
    const tasks = new TasksService(
      prisma,
      workspace,
      { sendEmail: jest.fn() } as any,
      config,
      events,
    );

    const module = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [TasksController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        RolesGuard,
        WorkspaceMembershipGuard,
        { provide: TasksService, useValue: tasks },
        { provide: AuthService, useValue: auth },
        { provide: ConfigService, useValue: config },
        { provide: MembershipService, useValue: membership },
        { provide: WorkspaceContextService, useValue: workspace },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: WorkspaceMembershipGuard },
      ],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.use((req: any, _res: any, next: any) => {
      req.url = req.url.replace(/^\/api\/v1(?=\/)/, '');
      next();
    });
    await app.init();

    const roles = await prisma.$queryRaw<
      Array<{ rolbypassrls: boolean; rolsuper: boolean }>
    >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  afterAll(async () => {
    await app?.close();
    if (createdWorkspaceIds.length > 0) {
      await admin.task.deleteMany({ where: { workspaceId: { in: createdWorkspaceIds } } });
      await admin.project.deleteMany({ where: { workspaceId: { in: createdWorkspaceIds } } });
      await admin.membership.deleteMany({ where: { workspaceId: { in: createdWorkspaceIds } } });
      await admin.workspace.deleteMany({ where: { id: { in: createdWorkspaceIds } } });
    }
    await admin?.user.deleteMany({
      where: { email: { endsWith: '@task-comments-rbac.example.com', mode: 'insensitive' } },
    });
    await prisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  async function fixture() {
    const workspace = await admin.workspace.create({
      data: {
        id: randomUUID(),
        slug: randomUUID(),
        displayName: 'Task comment RBAC fixture',
      },
    });
    createdWorkspaceIds.push(workspace.id);

    const makeUser = async (name: string, role: UserRole = UserRole.STAFF) => {
      const user = await admin.user.create({
        data: {
          email: email(name),
          username: email(name),
          firstName: 'Synthetic',
          lastName: name,
          keycloakId: randomUUID(),
          role,
        },
      });
      return user;
    };
    const author = await makeUser('author');
    const member = await makeUser('member');
    const outsider = await makeUser('outsider');
    const viewer = await makeUser('viewer');
    const manager = await makeUser('manager', UserRole.MANAGER);
    const adminUser = await makeUser('admin', UserRole.ADMIN);

    for (const user of [author, member, viewer, manager, adminUser]) {
      await admin.membership.create({
        data: {
          userKey: user.keycloakId!,
          workspaceId: workspace.id,
          role: user === viewer ? WorkspaceRole.VIEWER : WorkspaceRole.MEMBER,
          status: 'ACTIVE',
        },
      });
    }

    const project = await admin.project.create({
      data: {
        workspaceId: workspace.id,
        projectNumber: randomUUID(),
        title: 'Synthetic comment project',
        clientName: 'Synthetic client',
        createdById: author.id,
      },
    });
    const task = await admin.task.create({
      data: {
        workspaceId: workspace.id,
        projectId: project.id,
        title: 'Synthetic comment task',
        createdById: author.id,
      },
    });
    const comment = await admin.taskComment.create({
      data: {
        workspaceId: workspace.id,
        taskId: task.id,
        authorId: author.id,
        content: 'Original synthetic comment',
      },
    });
    return { workspace, task, comment, author, member, outsider, viewer, manager, adminUser };
  }

  const token = (user: User) => jwt.sign({ sub: user.id, email: user.email }, { expiresIn: '1h' });
  const http = (user: User, workspaceId: string) => ({
    get: (path: string) =>
      request(app.getHttpServer())
        .get(path)
        .set('Authorization', `Bearer ${token(user)}`)
        .set('X-Workspace-Id', workspaceId),
    post: (path: string) =>
      request(app.getHttpServer())
        .post(path)
        .set('Authorization', `Bearer ${token(user)}`)
        .set('X-Workspace-Id', workspaceId),
    patch: (path: string) =>
      request(app.getHttpServer())
        .patch(path)
        .set('Authorization', `Bearer ${token(user)}`)
        .set('X-Workspace-Id', workspaceId),
    delete: (path: string) =>
      request(app.getHttpServer())
        .delete(path)
        .set('Authorization', `Bearer ${token(user)}`)
        .set('X-Workspace-Id', workspaceId),
  });

  it('allows an active workspace member to list and post comments', async () => {
    const f = await fixture();

    const listed = await http(f.member, f.workspace.id).get(`/tasks/${f.task.id}/comments`);
    expect(listed.status).toBe(200);
    expect(listed.body).toHaveLength(1);
    expect(listed.body[0].content).toBe('Original synthetic comment');

    const posted = await http(f.member, f.workspace.id)
      .post(`/tasks/${f.task.id}/comments`)
      .send({ content: 'Member synthetic comment' });
    expect(posted.status).toBe(201);
    expect(posted.body.content).toBe('Member synthetic comment');
    expect(
      await admin.taskComment.count({ where: { workspaceId: f.workspace.id, taskId: f.task.id } }),
    ).toBe(2);
  });

  it('rejects a non-member on list, post, edit, and delete without writing', async () => {
    const f = await fixture();
    const before = await admin.taskComment.findUniqueOrThrow({ where: { id: f.comment.id } });

    expect(
      (await http(f.outsider, f.workspace.id).get(`/tasks/${f.task.id}/comments`)).status,
    ).toBe(403);
    expect(
      (
        await http(f.outsider, f.workspace.id)
          .post(`/tasks/${f.task.id}/comments`)
          .send({ content: 'Should not be written' })
      ).status,
    ).toBe(403);
    expect(
      (
        await http(f.outsider, f.workspace.id)
          .patch(`/tasks/comments/${f.comment.id}`)
          .send({ content: 'Should not edit' })
      ).status,
    ).toBe(403);
    expect(
      (
        await http(f.outsider, f.workspace.id).delete(
          `/tasks/${f.task.id}/comments/${f.comment.id}`,
        )
      ).status,
    ).toBe(403);

    expect(
      await admin.taskComment.count({ where: { workspaceId: f.workspace.id, taskId: f.task.id } }),
    ).toBe(1);
    await expect(
      admin.taskComment.findUniqueOrThrow({ where: { id: f.comment.id } }),
    ).resolves.toMatchObject({ content: before.content });
  });

  it('enforces author ownership, ADMIN edit, and MANAGER delete rules', async () => {
    const f = await fixture();

    const ownComment = await http(f.author, f.workspace.id)
      .post(`/tasks/${f.task.id}/comments`)
      .send({ content: 'Author-owned synthetic comment' });
    expect(ownComment.status).toBe(201);

    const ownEdit = await http(f.author, f.workspace.id)
      .patch(`/tasks/comments/${ownComment.body.id}`)
      .send({ content: 'Author edited own synthetic comment' });
    expect(ownEdit.status).toBe(200);
    expect(ownEdit.body.content).toBe('Author edited own synthetic comment');

    const ownDelete = await http(f.author, f.workspace.id).delete(
      `/tasks/${f.task.id}/comments/${ownComment.body.id}`,
    );
    expect(ownDelete.status).toBe(200);

    expect(
      (
        await http(f.member, f.workspace.id)
          .patch(`/tasks/comments/${f.comment.id}`)
          .send({ content: 'Peer cannot edit' })
      ).status,
    ).toBe(403);
    expect(
      (await http(f.member, f.workspace.id).delete(`/tasks/${f.task.id}/comments/${f.comment.id}`))
        .status,
    ).toBe(403);

    const adminEdit = await http(f.adminUser, f.workspace.id)
      .patch(`/tasks/comments/${f.comment.id}`)
      .send({ content: 'ADMIN edited synthetic comment' });
    expect(adminEdit.status).toBe(200);
    expect(adminEdit.body.content).toBe('ADMIN edited synthetic comment');

    const managerEdit = await http(f.manager, f.workspace.id)
      .patch(`/tasks/comments/${f.comment.id}`)
      .send({ content: 'MANAGER cannot edit' });
    expect(managerEdit.status).toBe(403);

    const managerDelete = await http(f.manager, f.workspace.id).delete(
      `/tasks/${f.task.id}/comments/${f.comment.id}`,
    );
    expect(managerDelete.status).toBe(200);
    expect(managerDelete.body).toEqual({
      deleted: true,
      commentId: f.comment.id,
      taskId: f.task.id,
    });
    await expect(admin.taskComment.findUnique({ where: { id: f.comment.id } })).resolves.toBeNull();
  });

  it('rejects a VIEWER workspace member from posting and leaves the count unchanged', async () => {
    const f = await fixture();
    const before = await admin.taskComment.count({ where: { workspaceId: f.workspace.id } });

    const response = await http(f.viewer, f.workspace.id)
      .post(`/tasks/${f.task.id}/comments`)
      .send({ content: 'Viewer must not write' });
    expect(response.status).toBe(403);
    expect(await admin.taskComment.count({ where: { workspaceId: f.workspace.id } })).toBe(before);
  });

  // AUD-PO-3: the users table is global, so a user id alone must not let a
  // member assign work (and its notification email) to another workspace.
  it('refuses an assignee from another workspace on create, assign and update (404)', async () => {
    const f = await fixture();
    const other = await admin.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Other customer fixture' },
    });
    createdWorkspaceIds.push(other.id);
    await admin.membership.create({
      data: {
        userKey: f.outsider.keycloakId!,
        workspaceId: other.id,
        role: WorkspaceRole.MEMBER,
        status: 'ACTIVE',
      },
    });
    const project = await admin.task.findUniqueOrThrow({
      where: { id: f.task.id },
      select: { projectId: true },
    });
    const before = await admin.task.count({ where: { workspaceId: f.workspace.id } });

    const created = await http(f.adminUser, f.workspace.id)
      .post('/tasks')
      .send({ projectId: project.projectId, title: 'Cross tenant', assignedToId: f.outsider.id });
    expect(created.status).toBe(404);
    const assigned = await http(f.adminUser, f.workspace.id)
      .patch(`/tasks/${f.task.id}/assign`)
      .send({ assignedToId: f.outsider.id });
    expect(assigned.status).toBe(404);
    const updated = await http(f.adminUser, f.workspace.id)
      .patch(`/tasks/${f.task.id}`)
      .send({ assignedToId: f.outsider.id });
    expect(updated.status).toBe(404);

    expect(await admin.task.count({ where: { workspaceId: f.workspace.id } })).toBe(before);
    await expect(admin.task.findUniqueOrThrow({ where: { id: f.task.id } })).resolves.toMatchObject(
      { assignedToId: null },
    );

    // A member of the request workspace is still accepted.
    const ok = await http(f.adminUser, f.workspace.id)
      .patch(`/tasks/${f.task.id}/assign`)
      .send({ assignedToId: f.member.id });
    expect(ok.status).toBe(200);
  });
});
