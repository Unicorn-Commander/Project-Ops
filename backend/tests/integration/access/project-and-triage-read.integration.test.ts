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
import { TriageController } from '../../../src/triage/triage.controller';
import { TriageService } from '../../../src/triage/triage.service';

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;

/**
 * Read access to one project and to triage proposals, proven over real HTTP
 * guards against PostgreSQL as the non-bypass application role.
 *
 * Before this suite existed: GET /projects/:id returned any project in the
 * workspace to any STAFF user who knew its id, and GET /triage/inbox and
 * GET /triage/proposals returned every proposal to every member, CLIENT
 * included.
 */
suite('project and triage read access: real HTTP/PostgreSQL', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let prisma: PrismaService;
  let jwt: JwtService;
  let triage: TriageService;
  const createdWorkspaceIds: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const domain = '@access-read.example.com';
  const email = (name: string) => `${name}-${randomUUID()}${domain}`;

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();

    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();

    const config = new ConfigService({
      JWT_SECRET: 'access-read-test-secret',
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    });
    const membership = new MembershipService(prisma, config);
    const users = new UsersService(prisma);
    jwt = new JwtService({ secret: 'access-read-test-secret' });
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
    triage = new TriageService(
      config,
      prisma,
      workspace,
      projects,
      {} as any,
      undefined,
      membership,
    );

    const module = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [ProjectsController, TriageController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        RolesGuard,
        WorkspaceMembershipGuard,
        WorkspaceMutationGuard,
        FederationActorGuard,
        { provide: ProjectsService, useValue: projects },
        { provide: TriageService, useValue: triage },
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
      await admin.triageProposal.deleteMany({ where });
      await admin.task.deleteMany({ where });
      await admin.project.deleteMany({ where });
      await admin.contact.deleteMany({ where });
      await admin.membership.deleteMany({ where });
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
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Access read fixture' },
    });
    createdWorkspaceIds.push(workspace.id);

    const makeUser = async (
      name: string,
      role: UserRole,
      workspaceRole: WorkspaceRole | null = WorkspaceRole.MEMBER,
    ) => {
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
      if (workspaceRole) {
        await admin.membership.create({
          data: {
            userKey: user.keycloakId!,
            workspaceId: workspace.id,
            role: workspaceRole,
            status: 'ACTIVE',
          },
        });
      }
      return user;
    };

    const owner = await makeUser('owner', UserRole.ADMIN, WorkspaceRole.OWNER);
    const manager = await makeUser('manager', UserRole.MANAGER);
    const lead = await makeUser('lead', UserRole.STAFF, WorkspaceRole.MANAGER);
    const assignee = await makeUser('assignee', UserRole.STAFF);
    const taskHolder = await makeUser('task-holder', UserRole.STAFF);
    const bystander = await makeUser('bystander', UserRole.STAFF);
    const client = await makeUser('client', UserRole.CLIENT, WorkspaceRole.VIEWER);
    const otherClient = await makeUser('other-client', UserRole.CLIENT, WorkspaceRole.VIEWER);

    const contact = await admin.contact.create({
      data: {
        workspaceId: workspace.id,
        firstName: 'Synthetic',
        lastName: 'Contact',
        email: client.email,
        userId: client.id,
        createdById: owner.id,
      },
    });

    const makeProject = (title: string, extra: Record<string, unknown> = {}) =>
      admin.project.create({
        data: {
          workspaceId: workspace.id,
          projectNumber: randomUUID(),
          title,
          clientName: 'Synthetic client',
          createdById: owner.id,
          ...extra,
        },
      });
    const shared = await makeProject('Synthetic shared project', {
      assignedToId: assignee.id,
      contactId: contact.id,
    });
    const closed = await makeProject('Synthetic closed project');
    await admin.task.create({
      data: {
        workspaceId: workspace.id,
        projectId: shared.id,
        title: 'Synthetic task',
        createdById: owner.id,
        assignedToId: taskHolder.id,
      },
    });

    const makeProposal = (title: string, proposedProjectId: string | null) =>
      admin.triageProposal.create({
        data: {
          workspaceId: workspace.id,
          sourceType: 'MANUAL',
          sourceActionItemId: randomUUID(),
          rawText: `raw text of ${title}`,
          proposedTitle: title,
          proposedProjectId,
          createdById: owner.id,
        },
      });
    const onShared = await makeProposal('routed to the shared project', shared.id);
    const onClosed = await makeProposal('routed to the closed project', closed.id);
    const unassigned = await makeProposal('needs a project', null);

    return {
      workspace,
      owner,
      manager,
      lead,
      assignee,
      taskHolder,
      bystander,
      client,
      otherClient,
      shared,
      closed,
      onShared,
      onClosed,
      unassigned,
    };
  }

  const token = (user: User) => jwt.sign({ sub: user.id, email: user.email }, { expiresIn: '1h' });
  const get = (user: User, workspaceId: string, path: string) =>
    request(app.getHttpServer())
      .get(path)
      .set('Authorization', `Bearer ${token(user)}`)
      .set('X-Workspace-Id', workspaceId);
  const ids = (body: Array<{ id: string }>) => body.map((row) => row.id).sort();

  describe('GET /projects/:id', () => {
    it('refuses a STAFF user who is not on the project, and does not leak the row', async () => {
      const f = await fixture();
      const res = await get(f.bystander, f.workspace.id, `/projects/${f.closed.id}`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('Synthetic closed project');

      // The same user is refused the project other people are working on too.
      expect((await get(f.bystander, f.workspace.id, `/projects/${f.shared.id}`)).status).toBe(404);
    });

    it('refuses a CLIENT user outright', async () => {
      const f = await fixture();
      for (const user of [f.client, f.otherClient]) {
        for (const project of [f.shared, f.closed]) {
          const res = await get(user, f.workspace.id, `/projects/${project.id}`);
          expect(res.status).toBe(403);
          expect(JSON.stringify(res.body)).not.toContain('Synthetic');
        }
      }
    });

    it('lets the assignee and a task holder open their project, but not another one', async () => {
      const f = await fixture();
      for (const user of [f.assignee, f.taskHolder]) {
        const own = await get(user, f.workspace.id, `/projects/${f.shared.id}`);
        expect(own.status).toBe(200);
        expect(own.body.id).toBe(f.shared.id);
        expect((await get(user, f.workspace.id, `/projects/${f.closed.id}`)).status).toBe(404);
      }
    });

    it('lets managers open every project in the workspace', async () => {
      const f = await fixture();
      for (const user of [f.owner, f.manager, f.lead]) {
        for (const project of [f.shared, f.closed]) {
          expect((await get(user, f.workspace.id, `/projects/${project.id}`)).status).toBe(200);
        }
      }
    });
  });

  describe('GET /triage/proposals and /triage/inbox', () => {
    it('refuses a CLIENT user on both routes', async () => {
      const f = await fixture();
      for (const path of ['/triage/proposals', '/triage/inbox']) {
        const res = await get(f.client, f.workspace.id, path);
        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('raw text of');
      }
    });

    it('lets a CLIENT see the unassigned proposal they submitted, but not another client one', async () => {
      // The route guard refuses a CLIENT (above), so this proves the service
      // clause itself: the same rule as main, for any caller that skips it.
      const f = await fixture();
      const submit = (title: string, createdById: string) =>
        admin.triageProposal.create({
          data: {
            workspaceId: f.workspace.id,
            sourceType: 'MANUAL',
            sourceActionItemId: randomUUID(),
            rawText: `raw text of ${title}`,
            proposedTitle: title,
            proposedProjectId: null,
            createdById,
          },
        });
      const own = await submit('the client asked for this', f.client.id);
      const theirs = await submit('another client asked for this', f.otherClient.id);

      // The shared project is linked to this client's contact, so the
      // proposal routed to it is theirs to read too (main's rule as well).
      const proposals = await triage.listProposals(f.workspace.id, f.client);
      expect(ids(proposals)).toEqual([own.id, f.onShared.id].sort());
      const inbox = await triage.listInbox(f.workspace.id, f.client);
      expect(ids(inbox)).toEqual([own.id]);

      const other = await triage.listProposals(f.workspace.id, f.otherClient);
      expect(ids(other)).toEqual([theirs.id]);
      expect(ids(await triage.listInbox(f.workspace.id, f.otherClient))).toEqual([theirs.id]);
      expect(JSON.stringify([proposals, inbox])).not.toContain('another client asked');
    });

    it('gives a STAFF user with no project nothing at all', async () => {
      const f = await fixture();
      for (const path of ['/triage/proposals', '/triage/inbox']) {
        const res = await get(f.bystander, f.workspace.id, path);
        expect(res.status).toBe(200);
        expect(res.body).toEqual([]);
      }
    });

    it('gives a STAFF user only the proposals routed to a project they can read', async () => {
      const f = await fixture();
      for (const user of [f.assignee, f.taskHolder]) {
        const proposals = await get(user, f.workspace.id, '/triage/proposals');
        expect(proposals.status).toBe(200);
        expect(ids(proposals.body)).toEqual([f.onShared.id]);

        const inbox = await get(user, f.workspace.id, '/triage/inbox');
        expect(inbox.status).toBe(200);
        expect(inbox.body).toEqual([]);
      }
    });

    it('gives managers every proposal and the whole unassigned inbox', async () => {
      const f = await fixture();
      for (const user of [f.owner, f.manager, f.lead]) {
        const proposals = await get(user, f.workspace.id, '/triage/proposals');
        expect(proposals.status).toBe(200);
        expect(ids(proposals.body)).toEqual([f.onShared.id, f.onClosed.id, f.unassigned.id].sort());

        const inbox = await get(user, f.workspace.id, '/triage/inbox');
        expect(inbox.status).toBe(200);
        expect(ids(inbox.body)).toEqual([f.unassigned.id]);
      }
    });
  });
});
