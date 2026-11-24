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
import { AuditService } from '../../../src/audit/audit.service';
import { JwtStrategy } from '../../../src/auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../../src/auth/guards/jwt-auth.guard';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceMembershipGuard } from '../../../src/common/workspace/workspace-membership.guard';
import { WorkspaceMutationGuard } from '../../../src/common/workspace/workspace-mutation.guard';
import { FederationActorGuard } from '../../../src/common/workspace/federation-actor.guard';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { RolesGuard } from '../../../src/common/guards/roles.guard';
import { ProjectsController } from '../../../src/projects/projects.controller';
import { ProjectsService } from '../../../src/projects/projects.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;

/**
 * AUD-PO-1: project numbers stay unique per workspace, proven over real HTTP
 * against PostgreSQL as the non-bypass application role. Concurrent creates
 * run on separate pooled connections, so the advisory lock (not the test
 * harness) is what keeps them from reading the same max.
 */
suite('project number: real HTTP/PostgreSQL', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let prisma: PrismaService;
  let jwt: JwtService;
  const createdWorkspaceIds: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const domain = '@project-number.example.com';
  const email = (name: string) => `${name}-${randomUUID()}${domain}`;
  const year = new Date().getFullYear();

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();

    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();

    const config = new ConfigService({
      JWT_SECRET: 'project-number-test-secret',
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    });
    const membership = new MembershipService(prisma, config);
    const users = new UsersService(prisma);
    jwt = new JwtService({ secret: 'project-number-test-secret' });
    const auth = new AuthService(
      users,
      jwt,
      config,
      prisma,
      { sendEmail: jest.fn() } as any,
      membership,
    );
    const workspace = new WorkspaceContextService(config, prisma, membership);
    const projects = new ProjectsService(
      prisma,
      new AuditService(prisma, workspace),
      workspace,
      { emit: jest.fn() } as any,
      undefined,
      membership,
    );

    const module = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [ProjectsController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        RolesGuard,
        WorkspaceMembershipGuard,
        WorkspaceMutationGuard,
        FederationActorGuard,
        { provide: ProjectsService, useValue: projects },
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
    await app.init();

    const roles = await prisma.$queryRaw<
      Array<{ rolbypassrls: boolean; rolsuper: boolean }>
    >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  afterAll(async () => {
    await app?.close();
    if (createdWorkspaceIds.length > 0) {
      const where = { workspaceId: { in: createdWorkspaceIds } };
      await admin.auditLog.deleteMany({ where });
      await admin.project.deleteMany({ where });
      await admin.membership.deleteMany({ where });
      await admin.projectNumberHighWater.deleteMany({ where });
      await admin.workspace.deleteMany({ where: { id: { in: createdWorkspaceIds } } });
    }
    await admin?.user.deleteMany({
      where: { email: { endsWith: domain, mode: 'insensitive' } },
    });
    await prisma?.$disconnect();
    await admin?.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  async function fixture() {
    const workspace = await admin.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Project number fixture' },
    });
    createdWorkspaceIds.push(workspace.id);
    const address = email('owner');
    const owner = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Synthetic',
        lastName: 'Owner',
        keycloakId: randomUUID(),
        role: UserRole.ADMIN,
      },
    });
    await admin.membership.create({
      data: {
        userKey: owner.keycloakId!,
        workspaceId: workspace.id,
        role: WorkspaceRole.OWNER,
        status: 'ACTIVE',
      },
    });
    return { workspace, owner };
  }

  const token = (user: User) => jwt.sign({ sub: user.id, email: user.email }, { expiresIn: '1h' });
  const create = (user: User, workspaceId: string, title: string) =>
    request(app.getHttpServer())
      .post('/projects')
      .set('Authorization', `Bearer ${token(user)}`)
      .set('X-Workspace-Id', workspaceId)
      .send({ title, clientName: 'Synthetic client' });

  // The number sequence is a per-workspace high-water mark; this suite's
  // fixtures are fresh random workspaces, so the first mint is always 1.
  const number = (p: { projectNumber: string }) => Number(p.projectNumber.slice(-6));
  it('create x3, delete the first, create again: 201 with a new unique number', async () => {
    const { workspace, owner } = await fixture();
    const made: Array<{ id: string; projectNumber: string }> = [];
    for (const title of ['one', 'two', 'three']) {
      const res = await create(owner, workspace.id, title);
      expect(res.status).toBe(201);
      made.push(res.body);
    }
    expect(made.map((p) => p.projectNumber)).toEqual([
      `PROJ-${year}-000001`,
      `PROJ-${year}-000002`,
      `PROJ-${year}-000003`,
    ]);

    // The product route must work: DELETE /projects/:id under the app role.
    // (On the pre-fix base this 500s after the 5 s tx timeout: the DELETE
    // audit row was written on a second connection whose FK check waited on
    // the delete's own row lock.)
    const removed = await request(app.getHttpServer())
      .delete(`/projects/${made[0].id}`)
      .set('Authorization', `Bearer ${token(owner)}`)
      .set('X-Workspace-Id', workspace.id);
    expect(removed.status).toBe(200);

    const again = await create(owner, workspace.id, 'four');
    expect(again.status).toBe(201);
    expect(again.body.projectNumber).toBe(`PROJ-${year}-000004`);
    expect(made.map((p) => number(p))).toEqual([1, 2, 3]);
    expect(number(again.body)).toBe(4);
  });

  it('concurrent creates on separate connections never collide', async () => {
    const { workspace, owner } = await fixture();
    const n = 8;
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) => create(owner, workspace.id, `parallel ${i}`)),
    );
    expect(results.map((r) => r.status)).toEqual(Array(n).fill(201));
    const numbers = results.map((r) => number(r.body));
    // Fresh workspace: exactly the first n sequences, never a gap or a repeat.
    expect([...numbers].sort((a, b) => a - b)).toEqual(
      Array.from({ length: n }, (_, i) => i + 1),
    );

    // The parallel requests really did run on more than one connection.
    const backends = await admin.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM pg_stat_activity
      WHERE usename = 'project_ops_app' AND datname = current_database()`;
    expect(Number(backends[0].n)).toBeGreaterThan(1);
  });

  it('deleting the NEWEST project never reissues its number', async () => {
    const { workspace, owner } = await fixture();
    const made: Array<{ id: string; projectNumber: string }> = [];
    for (const title of ['a', 'b', 'c']) {
      const res = await create(owner, workspace.id, title);
      expect(res.status).toBe(201);
      made.push(res.body);
    }
    expect(made.map((p) => number(p))).toEqual([1, 2, 3]);

    await admin.project.delete({ where: { id: made[2].id } });

    const again = await create(owner, workspace.id, 'd');
    expect(again.status).toBe(201);
    expect(number(again.body)).toBe(4);
  });

  // Item 3: DELETE /projects/:id returned 500 after the 5 s tx timeout under
  // project_ops_app: the DELETE audit row was written on a second pooled
  // connection (AuditService.log without the caller's tx) whose FK check waited
  // on the delete's own row lock. The audit must run on the same tx as the
  // delete, like the CREATE audit.
  it('DELETE /projects/:id returns 200 under the app role and writes the audit in-tx', async () => {
    const { workspace, owner } = await fixture();
    const res = await create(owner, workspace.id, 'delete me');
    expect(res.status).toBe(201);
    const id = res.body.id as string;
    const projectNumber = res.body.projectNumber as string;

    const removed = await request(app.getHttpServer())
      .delete(`/projects/${id}`)
      .set('Authorization', `Bearer ${token(owner)}`)
      .set('X-Workspace-Id', workspace.id);
    expect(removed.status).toBe(200);

    const rows = await admin.project.findMany({ where: { id } });
    expect(rows).toEqual([]);
    // The delete's ON DELETE SET NULL nulls the audit's projectId, so the
    // row is found by resource/resourceId, not by project.
    const audits = await admin.auditLog.findMany({
      where: { workspaceId: workspace.id, action: 'DELETE', resource: 'Project', resourceId: id },
      orderBy: { timestamp: 'desc' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toMatchObject({ projectNumber });
  });
});
