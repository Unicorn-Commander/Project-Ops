import { randomUUID } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { PassportModule } from '@nestjs/passport';
import { APP_GUARD } from '@nestjs/core';
import { PrismaClient, User, UserRole, WorkspaceRole } from '@prisma/client';
import request from 'supertest';
import { AuditService } from '../../../src/audit/audit.service';
import { AuditController } from '../../../src/audit/audit.controller';
import { BillableRollupService } from '../../../src/time-tracking/billing/billable-rollup.service';
import { BillableDraftAssembler } from '../../../src/time-tracking/billing/billable-draft.assembler';
import { InvoicePdfService } from '../../../src/time-tracking/billing/invoice-pdf.service';
import {
  ACCOUNTING_OPS_PORT,
  AccountingOpsPort,
  AoCreateResult,
} from '../../../src/time-tracking/billing/accounting-ops.port';
import { EntryFinancialsService } from '../../../src/time-tracking/entry-financials.service';
import { RateResolverService } from '../../../src/time-tracking/rate-resolver.service';
import { ReportsService } from '../../../src/time-tracking/reports.service';
import { RoundingService } from '../../../src/time-tracking/rounding.service';
import { TimeEntryService } from '../../../src/time-tracking/time-entry.service';
import { TimerService } from '../../../src/time-tracking/timer.service';
import { TimesheetService } from '../../../src/time-tracking/timesheet.service';
import { AgentActorService } from '../../../src/auth/agent-actor.service';
import { AuthService } from '../../../src/auth/auth.service';
import { JwtStrategy } from '../../../src/auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../../src/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../src/common/guards/roles.guard';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { ProjectsService } from '../../../src/projects/projects.service';
import { WorkspaceMembershipGuard } from '../../../src/common/workspace/workspace-membership.guard';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { newDocumentKey } from '../../../src/documents/document-keys';
import { DocumentsService } from '../../../src/documents/documents.service';
import { AutomationsService } from '../../../src/automations/automations.service';
import { AutomationContext } from '../../../src/automations/automation-context';
import { TasksService } from '../../../src/tasks/tasks.service';
import { NotificationsService } from '../../../src/notifications/notifications.service';
import { EmailService } from '../../../src/email/email.service';
import { CustomFieldsService } from '../../../src/custom-fields/custom-fields.service';
import { ProjectOpsTools, Wave2Deps } from '../../../src/mcp/mcp.tools';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { UsersService } from '../../../src/users/users.service';
import { WorkspacesService } from '../../../src/workspaces/workspaces.service';
import { WorkspacesController } from '../../../src/workspaces/workspaces.controller';
import { webAppSessionContext } from '../../../src/auth/web-app-session';

const ADMIN_URL = process.env.INVITATION_ADMIN_DATABASE_URL;
const APP_URL = process.env.INVITATION_APP_DATABASE_URL;
export const RUNS = Boolean(ADMIN_URL && APP_URL);

const DOMAIN = '@iso1.example.com';
export const OTHER = 'ZZ-OTHER';
export const JWT_SECRET = 'iso1-test-secret';
const PO_SESSION_SECRET = 'iso1-web-session-test-secret';

export interface Iso1Fixture {
  wsA: string;
  wsB: string;
  ownerA: User;
  managerA: User;
  managerB: User;
  projectA: { id: string; projectNumber: string };
  projectB: { id: string; projectNumber: string };
  taskA: string;
  taskB: string;
  docA: string;
  docB: string;
  /** Every user this fixture created, including ones tests add later. */
  userKeys: Set<string>;
}

export interface Iso1App {
  app: INestApplication;
  jwt: JwtService;
  /** Builds the tools addressed at `workspaceId` with the harness bearer. */
  toolsFor(workspaceId: string, bearerToken?: string | null): ProjectOpsTools;
  /**
   * The fixture Accounting-Ops port behind the rollup the MCP tools delegate
   * to (not live by default, the same port the iso2 harness builds). Tests
   * that need a live sync port flip `isLive` / `getInvoice` in place.
   */
  ao: AccountingOpsPort;
  /** The real CustomFieldsService the tools delegate to (Wave 2). */
  cfService: CustomFieldsService;
  /** The WorkspaceContextService the harness services share. */
  workspace: WorkspaceContextService;
  // The shared spine instances the iso2 harness re-uses (iso2.harness.ts
  // buildIso2App takes them to keep one real app per suite).
  config: ConfigService;
  membership: MembershipService;
  audit: AuditService;
  users: UsersService;
  auth: AuthService;
  agentActors: AgentActorService;
  minio: unknown;
  events: EventEmitter2;
}

/**
 * Task ISO-1 harness: two real workspaces (A and B) with signed-in members,
 * the real global guard chain (JWT + workspace membership + roles) over the
 * real audit and workspace controllers, and the MCP tool functions, all on
 * the given Prisma client (the non-bypass application role). Every object in
 * workspace B carries the OTHER marker, so "A never receives OTHER" is one
 * assertion per response.
 */
export async function buildIso1App(prisma: PrismaService): Promise<Iso1App> {
  const config = new ConfigService({
    JWT_SECRET,
    PO_SESSION_JWT_SECRET: PO_SESSION_SECRET,
    PROJECT_OPS_TENANCY_ENABLED: 'true',
    PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    TIME_TRACKING_ENABLED: 'true',
  });
  const membership = new MembershipService(prisma, config);
  const workspace = new WorkspaceContextService(config, prisma, membership);
  const audit = new AuditService(prisma, workspace);
  const workspaces = new WorkspacesService(prisma, config, membership, {} as any, audit);
  const users = new UsersService(prisma);
  const emailStub = { sendEmail: jest.fn() } as unknown as EmailService;
  const jwt = new JwtService({ secret: JWT_SECRET });
  const auth = new AuthService(users, jwt, config, prisma, emailStub, membership);
  const agentActors = new AgentActorService(config, prisma, membership, audit);
  const minio = {
    getPresignedDownloadUrl: jest.fn(
      async (key: string) => `https://files.fixture.example/${encodeURIComponent(key)}`,
    ),
    uploadObject: jest.fn(async () => undefined),
    getBucketName: jest.fn(() => 'fixture'),
  };
  const documents = new DocumentsService(prisma, minio as any, audit, workspace);
  const events = { emit: jest.fn() } as unknown as EventEmitter2;
  // PO-155-G3: ProjectOpsTools now REQUIRES ProjectsService (create_project
  // mints its number through the shared high-water sequence).
  const projects = new ProjectsService(prisma, audit, workspace, events, undefined, membership);

  // The real time-tracking spine, on the same prisma/config/workspace instances
  // as everything else in this harness (update_time_entry delegates to
  // TimeEntryService; wiring the real deps means its RLS-scoped loadOwned is
  // what the iso1-mcp-writes suite exercises).
  const rounding = new RoundingService();
  const rateResolver = new RateResolverService(prisma);
  const financials = new EntryFinancialsService(prisma, rateResolver, rounding);
  const timeEntryService = new TimeEntryService(
    prisma,
    financials,
    audit,
    events,
    config,
    workspace,
  );
  const timerService = new TimerService(prisma, financials, audit, events, config, workspace);
  const timesheetService = new TimesheetService(prisma, audit, events, config, workspace);
  const reportsService = new ReportsService(prisma, workspace);
  // The fixture AO port is not live by default (the rollup then returns the
  // stable DRAFT_ONLY preview path); tests that need a live port flip this in
  // place. Real services + jest mocks only (never `any`): Wave2Deps is typed.
  const ao: AccountingOpsPort = {
    isLive: jest.fn(() => false),
    createInvoiceFromDraft: jest.fn(async (): Promise<AoCreateResult> => ({
      ok: false,
      reason: 'DISABLED',
      message: 'Live Accounting-Ops invoicing is off.',
    })),
    issueInvoice: jest.fn(),
    getInvoice: jest.fn(async () => null),
  };
  const rollupService = new BillableRollupService(
    prisma,
    audit,
    events,
    config,
    new BillableDraftAssembler(),
    new InvoicePdfService(minio as any),
    ao,
    workspace,
  );
  // The Wave 2 services the MCP tools delegate to (automations + custom
  // fields), on the SAME prisma/config/workspace/audit instances as
  // everything else in this harness. Reporting / capacity / approvals stay
  // stubbed: the ISO-2B doors never touch them, and Wave2Deps accepts
  // `null` for the fields a tool does not call (the tool surfaces a clear
  // error if one of them is actually used).
  const emailService = new EmailService(prisma, config);
  const tasksService = new TasksService(
    prisma,
    workspace,
    emailService,
    config,
    events,
    undefined,
    undefined,
  );
  const notificationsService = new NotificationsService(prisma, workspace, membership);
  const automationsService = new AutomationsService(
    workspace,
    config,
    tasksService,
    notificationsService,
    new AutomationContext(),
  );
  const cfService = new CustomFieldsService(prisma, workspace, audit);

  const module = await Test.createTestingModule({
    imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
    controllers: [AuditController, WorkspacesController],
    providers: [
      JwtStrategy,
      JwtAuthGuard,
      RolesGuard,
      WorkspaceMembershipGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: AuditService, useValue: audit },
      { provide: WorkspacesService, useValue: workspaces },
      { provide: AuthService, useValue: auth },
      { provide: AgentActorService, useValue: agentActors },
      { provide: UsersService, useValue: users },
      { provide: ConfigService, useValue: config },
      { provide: MembershipService, useValue: membership },
      { provide: WorkspaceContextService, useValue: workspace },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: WorkspaceMembershipGuard },
    ],
  }).compile();

  const app = module.createNestApplication();
  app.use(webAppSessionContext);
  await app.init();

  const toolsFor = (workspaceId: string, bearerToken: string | null = null) =>
    new ProjectOpsTools(
      prisma,
      minio as any,
      { log: () => undefined, warn: () => undefined, error: () => undefined } as any,
      projects,
      undefined,
      {
        timer: timerService,
        timeEntry: timeEntryService,
        timesheet: timesheetService,
        reports: reportsService,
        rollup: rollupService,
        workspace,
      },
      bearerToken,
      workspace,
      events,
      {
        automations: automationsService,
        customFields: cfService,
        reporting: null,
        capacity: null,
        approvals: null,
      } as unknown as Wave2Deps,
      workspaces,
      workspaceId,
      audit,
      undefined,
      documents,
    );

  return {
    app,
    jwt,
    toolsFor,
    ao,
    cfService,
    workspace,
    config,
    membership,
    audit,
    users,
    auth,
    agentActors,
    minio,
    events,
  };
}

export async function createIso1Fixture(admin: PrismaClient): Promise<Iso1Fixture> {
  const fixture: Pick<Iso1Fixture, 'userKeys'> = { userKeys: new Set() };
  const makeWorkspace = async (label: string) => {
    const workspace = await admin.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: `ISO-1 ${label}` },
    });
    return workspace.id;
  };
  const wsA = await makeWorkspace('A');
  const wsB = await makeWorkspace('B');

  const makeUser = async (ws: string, name: string, role: UserRole, wsRole: WorkspaceRole) => {
    const address = `${name}-${randomUUID()}${DOMAIN}`;
    const user = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Synthetic',
        lastName: name,
        keycloakId: randomUUID(),
        role,
      },
    });
    fixture.userKeys.add(user.id);
    await admin.membership.create({
      data: { userKey: user.keycloakId!, workspaceId: ws, role: wsRole, status: 'ACTIVE' },
    });
    return user;
  };
  const ownerA = await makeUser(wsA, 'owner-a', UserRole.ADMIN, WorkspaceRole.OWNER);
  const managerA = await makeUser(wsA, 'manager-a', UserRole.ADMIN, WorkspaceRole.MANAGER);
  const managerB = await makeUser(wsB, 'manager-b', UserRole.ADMIN, WorkspaceRole.MANAGER);

  const makeProject = async (ws: string, title: string, createdById: string) => {
    const project = await admin.project.create({
      data: {
        workspaceId: ws,
        projectNumber: randomUUID(),
        title,
        clientName: 'Synthetic client',
        createdById,
      },
    });
    return { id: project.id, projectNumber: project.projectNumber };
  };
  const projectA = await makeProject(wsA, 'ISO-1 A project', ownerA.id);
  const projectB = await makeProject(wsB, `${OTHER} B project`, ownerA.id);

  const makeTask = async (ws: string, projectId: string, title: string, createdById: string) => {
    const task = await admin.task.create({
      data: { workspaceId: ws, projectId, title, createdById },
    });
    return task.id;
  };
  const taskA = await makeTask(wsA, projectA.id, 'ISO-1 A task', ownerA.id);
  const taskB = await makeTask(wsB, projectB.id, `${OTHER} B task`, ownerA.id);

  const makeDocument = async (
    ws: string,
    projectId: string,
    fileName: string,
    uploadedById: string,
  ) => {
    const document = await admin.document.create({
      data: {
        workspaceId: ws,
        projectId,
        uploadedById,
        fileName,
        fileSize: 10,
        mimeType: 'text/plain',
        s3Key: newDocumentKey(ws, fileName),
        s3Bucket: 'fixture',
        status: 'UPLOADED',
      },
    });
    return document.id;
  };
  const docA = await makeDocument(wsA, projectA.id, 'iso1-a.txt', ownerA.id);
  const docB = await makeDocument(wsB, projectB.id, `${OTHER}-b.txt`, ownerA.id);

  return {
    wsA,
    wsB,
    ownerA,
    managerA,
    managerB,
    projectA,
    projectB,
    taskA,
    taskB,
    docA,
    docB,
    userKeys: fixture.userKeys,
  };
}

export async function cleanupIso1Fixture(admin: PrismaClient, f: Iso1Fixture) {
  const ws = { workspaceId: { in: [f.wsA, f.wsB] } };
  const userIds = [...f.userKeys];
  await admin.auditLog.deleteMany({ where: ws });
  await admin.timeEntry.deleteMany({ where: ws });
  await admin.taskComment.deleteMany({ where: ws });
  await admin.document.deleteMany({ where: ws });
  await admin.task.deleteMany({ where: ws });
  await admin.project.deleteMany({ where: ws });
  await admin.organization.deleteMany({ where: ws });
  await admin.membership.deleteMany({ where: ws });
  await admin.workspace.deleteMany({ where: { id: { in: [f.wsA, f.wsB] } } });
  // Fixture users may still be referenced by rows outside the two workspaces
  // (contacts, tokens, views); delete in FK order and tolerate leftovers.
  const byUser = { userId: { in: userIds } };
  await admin.taskComment
    .deleteMany({ where: { authorId: { in: userIds } } })
    .catch(() => undefined);
  await admin.timeEntry.deleteMany({ where: byUser }).catch(() => undefined);
  await admin.personalAccessToken.deleteMany({ where: byUser }).catch(() => undefined);
  await admin.notification.deleteMany({ where: byUser }).catch(() => undefined);
  await admin.savedView.deleteMany({ where: byUser }).catch(() => undefined);
  await admin.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
  await admin.user
    .deleteMany({ where: { email: { endsWith: DOMAIN, mode: 'insensitive' } } })
    .catch(() => undefined);
}

export const iso1Token = (jwt: JwtService, user: User) =>
  jwt.sign(
    { sub: user.id, email: user.email, po_session: true },
    { secret: PO_SESSION_SECRET, expiresIn: '1h' },
  );

export const iso1Call = (
  app: INestApplication,
  jwt: JwtService,
  user: User,
  workspaceId: string,
  method: 'get' | 'post' | 'patch' | 'delete',
  path: string,
  body?: unknown,
) => {
  const req = request(app.getHttpServer())
    [method](path)
    .set('Authorization', `Bearer ${iso1Token(jwt, user)}`)
    .set('X-Workspace-Id', workspaceId);
  return body === undefined ? req : req.send(body as object);
};

export const text = (value: unknown) => JSON.stringify(value);
export const expectNoOther = (body: unknown) => expect(text(body)).not.toContain(OTHER);
