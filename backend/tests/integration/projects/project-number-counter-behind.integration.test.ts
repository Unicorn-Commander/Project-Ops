/**
 * PO-155-G1: the project-number high-water counter must never fall behind the
 * live rows. The upsert's ON CONFLICT path used to be `last = last + 1`, so a
 * counter left behind its live rows (a dogfood rollback then roll-forward, two
 * images at once, an import or a restore that lands projects without the
 * counter) made EVERY project create in that workspace+year fail with P2002
 * (500) forever: the counter kept handing out a number that a live row already
 * holds. The fix advances the mark to GREATEST(last + 1, live max + 1), with
 * the live max computed in the SAME statement, scoped to the same workspace
 * (the GUC the RLS fence pins) and year.
 *
 * This suite proves it against a real Postgres, over real HTTP, as the
 * NOBYPASSRLS application role, the same way
 * project-number.integration.test.ts runs (and mirrors
 * PrismaService.withWorkspace: an interactive $transaction that pins the
 * per-request GUC via set_config('app.current_workspace', <id>, true)).
 *
 * It does NOT drive the Nest service's upsert directly: it drives the real
 * create HTTP route, so the whole chain (controller, guard, workspace tx,
 * generateProjectNumber, project insert) runs under the app role and RLS. To
 * get the counter behind its live rows the suite plants, as the owner role, a
 * counter row with a low `last` AND a live project row with a HIGHER number in
 * the same workspace+year (exactly the import/restore shape). On main the next
 * create fails with 500/P2002; with the fix it takes the live max + 1.
 *
 * Connection: INVITATION_ADMIN_DATABASE_URL (the owner/superuser, plants the
 * fixtures) and INVITATION_APP_DATABASE_URL (the non-bypass app role, serves
 * the HTTP route). If either is unset the suite is skipped, so it is safe in
 * environments that have not provisioned the role.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { INestApplication, ValidationPipe } from '@nestjs/common';

// The checked-out source of the service under test. jest runs with rootDir
// backend/ (tests/jest-integration.json), so process.cwd() is backend/ and the
// service source sits at src/projects/projects.service.ts relative to it.
const SERVICE_SOURCE = join(process.cwd(), 'src', 'projects', 'projects.service.ts');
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

suite('project number: counter behind live rows (as project_ops_app)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let prisma: PrismaService;
  let jwt: JwtService;
  const createdWorkspaceIds: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const domain = '@counter-behind.example.com';
  const email = (name: string) => `${name}-${randomUUID()}${domain}`;
  const year = new Date().getFullYear();

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();

    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();

    const config = new ConfigService({
      JWT_SECRET: 'counter-behind-test-secret',
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    });
    const membership = new MembershipService(prisma, config);
    const users = new UsersService(prisma);
    jwt = new JwtService({ secret: 'counter-behind-test-secret' });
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
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Counter-behind fixture' },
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

  /**
   * Plant a counter row with a low `last` and a live project row with a HIGHER
   * number in the same workspace+year, as the owner role: the import/restore
   * shape that leaves the counter behind its live rows. The live row's createdById
   * is the owner (createdById is NOT NULL and FK-referenced).
   */
  async function plantBehind(
    workspaceId: string,
    owner: User,
    counterLast: number,
    liveNumber: number,
  ) {
    const num = `PROJ-${year}-${String(liveNumber).padStart(6, '0')}`;
    await admin.$transaction([
      admin.projectNumberHighWater.upsert({
        where: { workspaceId_year: { workspaceId, year } },
        update: { last: counterLast },
        create: { workspaceId, year, last: counterLast },
      }),
      admin.project.create({
        data: {
          workspaceId,
          projectNumber: num,
          title: 'Imported (restored) project',
          clientName: 'Synthetic client',
          createdById: owner.id,
        },
      }),
    ]);
  }

  const token = (user: User) => jwt.sign({ sub: user.id, email: user.email }, { expiresIn: '1h' });
  const create = (user: User, workspaceId: string, title: string) =>
    request(app.getHttpServer())
      .post('/projects')
      .set('Authorization', `Bearer ${token(user)}`)
      .set('X-Workspace-Id', workspaceId)
      .send({ title, clientName: 'Synthetic client' });

  /** Mirror of PrismaService.withWorkspace: SET LOCAL the GUC, run fn on tx. */
  function withWorkspace<T>(workspaceId: string | null, fn: (tx: any) => Promise<T>): Promise<T> {
    return prisma.$transaction(async (tx) => {
      if (workspaceId !== null) {
        await tx.$executeRaw`SELECT set_config('app.current_workspace', ${workspaceId}, true)`;
      }
      return fn(tx);
    });
  }

  it('counter at 2 with a live PROJ-000003 row: the next create is PROJ-000004, not P2002', async () => {
    const { workspace, owner } = await fixture();
    await plantBehind(workspace.id, owner, 2, 3);

    // The owner really planted the import shape: a counter row behind a live row.
    const counter = await admin.projectNumberHighWater.findUnique({
      where: { workspaceId_year: { workspaceId: workspace.id, year } },
    });
    expect(counter?.last).toBe(2);
    const live = await admin.project.findFirst({ where: { workspaceId: workspace.id } });
    expect(live?.projectNumber).toBe(`PROJ-${year}-000003`);

    // ON MAIN THIS 500s (P2002): the counter hands out 3, which the live row
    // already holds. With the fix the mark jumps to the live max + 1 = 4.
    const res = await create(owner, workspace.id, 'created after restore');
    expect(res.status).toBe(201);
    expect(res.body.projectNumber).toBe(`PROJ-${year}-000004`);
  });

  it('a counter ahead of the live rows still just increments', async () => {
    const { workspace, owner } = await fixture();
    // Counter at 9, live max 1: the mark is AHEAD, so it advances to 10 (not 2).
    await plantBehind(workspace.id, owner, 9, 1);

    const res = await create(owner, workspace.id, 'ahead of the rows');
    expect(res.status).toBe(201);
    expect(res.body.projectNumber).toBe(`PROJ-${year}-000010`);
  });

  it("another workspace's rows never move this workspace's counter", async () => {
    const a = await fixture();
    const b = await fixture();
    // A: counter at 2, live row at 3. B: a live row at 9 (no counter row).
    await plantBehind(a.workspace.id, a.owner, 2, 3);
    await admin.project.create({
      data: {
        workspaceId: b.workspace.id,
        projectNumber: `PROJ-${year}-000009`,
        title: 'Other workspace row',
        clientName: 'Synthetic client',
        createdById: b.owner.id,
      },
    });

    // A's next create jumps to 4 (A's own live max + 1), not 10 (B's max + 1).
    const resA = await create(a.owner, a.workspace.id, 'A after restore');
    expect(resA.status).toBe(201);
    expect(resA.body.projectNumber).toBe(`PROJ-${year}-000004`);
    const counterA = await admin.projectNumberHighWater.findUnique({
      where: { workspaceId_year: { workspaceId: a.workspace.id, year } },
    });
    expect(counterA?.last).toBe(4);

    // B's first mint starts from B's own live max (9) + 1 = 10: B's rows are
    // read, A's are not, and neither workspace moved the other's counter.
    const resB = await create(b.owner, b.workspace.id, 'B first mint');
    expect(resB.status).toBe(201);
    expect(resB.body.projectNumber).toBe(`PROJ-${year}-000010`);
  });

  it('two concurrent creates from a behind counter get two distinct numbers', async () => {
    const { workspace, owner } = await fixture();
    await plantBehind(workspace.id, owner, 2, 3);

    // Two parallel creates on separate pooled connections. The advisory lock
    // (not the harness) serialises them, so they read the mark in order: one
    // takes 4, the other 5. On main BOTH 500 with P2002 (both hand out 3).
    const results = await Promise.all([
      create(owner, workspace.id, 'concurrent one'),
      create(owner, workspace.id, 'concurrent two'),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    const numbers = results.map((r) => Number(r.body.projectNumber.slice(-6)));
    expect(new Set(numbers).size).toBe(2);
    expect(numbers).toContain(4);
    expect(numbers).toContain(5);
  });

  it('the service upsert takes GREATEST on the ON CONFLICT path, as project_ops_app, under the GUC', async () => {
    // Guard against a silent regression to the old upsert (last = last + 1):
    // the service source must still carry the GREATEST ON CONFLICT path. The
    // SQL below is the statement the service issues (same text); running it
    // here proves the semantics under RLS, the source assertion proves the
    // service ships it (tests run the checked-out source via ts-jest).
    const serviceSource = readFileSync(SERVICE_SOURCE, 'utf8');
    expect(serviceSource).toContain(
      'DO UPDATE SET "last" = GREATEST("project_number_high_water"."last" + 1',
    );
    expect(serviceSource).not.toContain(
      'DO UPDATE SET "last" = "project_number_high_water"."last" + 1',
    );

    const { workspace, owner } = await fixture();
    await plantBehind(workspace.id, owner, 2, 3);

    // The exact SQL the service issues, run on the app role's own transaction
    // with the workspace GUC pinned (the RLS fence is live under this role).
    // Under the GUC the live CTE sees only this workspace's rows, so the mark
    // advances to GREATEST(2 + 1, 3 + 1) = 4.
    const rows = await withWorkspace<Array<{ last: number }>>(
      workspace.id,
      (tx) =>
        tx.$queryRaw`
      WITH live (m) AS (
        SELECT COALESCE(MAX(CAST(SUBSTRING("projectNumber" FROM 13 FOR 6) AS INTEGER)), 0) AS m
        FROM "projects"
        WHERE "workspaceId" = ${workspace.id}
          AND "projectNumber" LIKE 'PROJ-' || ${year} || '-%'
      )
      INSERT INTO "project_number_high_water" ("workspaceId", "year", "last")
      VALUES (${workspace.id}, ${year}, (SELECT m + 1 FROM live))
      ON CONFLICT ("workspaceId", "year")
      DO UPDATE SET "last" = GREATEST("project_number_high_water"."last" + 1, (SELECT m + 1 FROM live))
      RETURNING "last"
    `,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].last).toBe(4);
  });
});
