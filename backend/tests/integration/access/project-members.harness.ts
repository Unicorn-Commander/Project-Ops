import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { UsersService } from '../../../src/users/users.service';
import { AuthService } from '../../../src/auth/auth.service';
import { AuditService } from '../../../src/audit/audit.service';
import { AuditController } from '../../../src/audit/audit.controller';
import { JwtStrategy } from '../../../src/auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../../src/auth/guards/jwt-auth.guard';
import { webAppSessionContext } from '../../../src/auth/web-app-session';
import { InvitationSessionGuard } from '../../../src/auth/guards/invitation-session.guard';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceMembershipGuard } from '../../../src/common/workspace/workspace-membership.guard';
import { WorkspaceMutationGuard } from '../../../src/common/workspace/workspace-mutation.guard';
import { FederationActorGuard } from '../../../src/common/workspace/federation-actor.guard';
import { TimeTrackingEnabledGuard } from '../../../src/common/workspace/time-tracking-enabled.guard';
import { GuestAccessGuard } from '../../../src/common/workspace/guest-access.guard';
import { GuestViewInterceptor } from '../../../src/common/workspace/guest-view.interceptor';
import { PublicUserInterceptor } from '../../../src/common/serialization/public-user.interceptor';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { RolesGuard } from '../../../src/common/guards/roles.guard';
import { ProjectsController } from '../../../src/projects/projects.controller';
import { ProjectsService } from '../../../src/projects/projects.service';
import { ProjectMembersController } from '../../../src/projects/project-members.controller';
import { ProjectMembersService } from '../../../src/projects/project-members.service';
import { TasksController } from '../../../src/tasks/tasks.controller';
import { TasksService } from '../../../src/tasks/tasks.service';
import { DocumentsController } from '../../../src/documents/documents.controller';
import { DocumentsService } from '../../../src/documents/documents.service';
import { CommentsController } from '../../../src/comments/comments.controller';
import { CommentsService } from '../../../src/comments/comments.service';
import { TriageController } from '../../../src/triage/triage.controller';
import { TriageService } from '../../../src/triage/triage.service';
import { WorkspacesController } from '../../../src/workspaces/workspaces.controller';
import { WorkspacesService } from '../../../src/workspaces/workspaces.service';
import { WorkspaceInvitationsController } from '../../../src/workspaces/workspace-invitations.controller';
import { WorkspaceInvitationsService } from '../../../src/workspaces/workspace-invitations.service';
import { ReportingController } from '../../../src/reporting/reporting.controller';
import { ReportingService } from '../../../src/reporting/reporting.service';
import { CapacityController } from '../../../src/capacity/capacity.controller';
import { CapacityService } from '../../../src/capacity/capacity.service';
import { OrganizationsController } from '../../../src/organizations/organizations.controller';
import { OrganizationsService } from '../../../src/organizations/organizations.service';
import { ContactsController } from '../../../src/contacts/contacts.controller';
import { ContactsService } from '../../../src/contacts/contacts.service';
import { AutomationsController } from '../../../src/automations/automations.controller';
import { AutomationsService } from '../../../src/automations/automations.service';
import { CustomFieldsController } from '../../../src/custom-fields/custom-fields.controller';
import { CustomFieldsService } from '../../../src/custom-fields/custom-fields.service';
import { DashboardController } from '../../../src/dashboard/dashboard.controller';
import { DashboardService } from '../../../src/dashboard/dashboard.service';
import { BillingController } from '../../../src/time-tracking/billing/billing.controller';
import { BillableRollupService } from '../../../src/time-tracking/billing/billable-rollup.service';
import { BillingRatesController } from '../../../src/time-tracking/billing-rates.controller';
import { BillingRateService } from '../../../src/time-tracking/billing-rate.service';
import { ReportsController } from '../../../src/time-tracking/reports.controller';
import { ReportsService } from '../../../src/time-tracking/reports.service';
import { TimeEntriesController } from '../../../src/time-tracking/time-entries.controller';
import { TimeEntryService } from '../../../src/time-tracking/time-entry.service';
import { TimerService } from '../../../src/time-tracking/timer.service';
import { ProjectOpsTools } from '../../../src/mcp/mcp.tools';

export const PROJECT_MEMBERS_JWT_SECRET = 'project-members-test-secret';
export const PROJECT_MEMBERS_WEB_SECRET = 'project-members-web-test-secret';

export interface ProjectMembersHarness {
  app: INestApplication;
  jwt: JwtService;
  membership: MembershipService;
  workspace: WorkspaceContextService;
  projects: ProjectsService;
  tasks: TasksService;
  triage: TriageService;
  /** The MCP tool functions, bound to the workspace a request addressed. */
  toolsFor(workspaceId: string): ProjectOpsTools;
}

/**
 * The application as a project GUEST meets it: the real global guard chain
 * (JWT, workspace membership, guest default deny), both response
 * interceptors, the real project, task, document, comment, triage, workspace
 * and project-member services, and the MCP tool functions, all on the given
 * Prisma client (the non-bypass application role in CI).
 *
 * The deny-list controllers (audit, reports, capacity, organizations,
 * contacts, billing, automations, custom fields, dashboard, time entries,
 * invitations) are the real controllers over EMPTY services: a guest must be
 * refused by the guard before any of them is reached, so a request that got
 * through would fail loudly with a 500 instead of passing by accident.
 */
export async function buildProjectMembersApp(
  prisma: PrismaService,
): Promise<ProjectMembersHarness> {
  const config = new ConfigService({
    JWT_SECRET: PROJECT_MEMBERS_JWT_SECRET,
    PO_SESSION_JWT_SECRET: PROJECT_MEMBERS_WEB_SECRET,
    PROJECT_OPS_TENANCY_ENABLED: 'true',
    PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    TIME_TRACKING_ENABLED: 'true',
  });
  const membership = new MembershipService(prisma, config);
  const users = new UsersService(prisma);
  const jwt = new JwtService({ secret: PROJECT_MEMBERS_JWT_SECRET });
  const auth = new AuthService(
    users,
    jwt,
    config,
    prisma,
    { sendEmail: jest.fn() } as any,
    membership,
  );
  const workspace = new WorkspaceContextService(config, prisma, membership);
  const audit = new AuditService(prisma, workspace);
  const events = { emit: jest.fn() } as any;
  const minio = {
    getPresignedDownloadUrl: jest.fn(
      async (key: string) => `https://files.fixture.example/${encodeURIComponent(key)}`,
    ),
  } as any;

  const projects = new ProjectsService(prisma, audit, workspace, events, undefined, membership);
  const projectMembers = new ProjectMembersService(workspace, audit, membership);
  const tasks = new TasksService(
    prisma,
    workspace,
    { sendEmail: jest.fn() } as any,
    config,
    events,
  );
  const documents = new DocumentsService(prisma, minio, audit, workspace);
  const notifications = { createMentionNotifications: jest.fn(async () => undefined) } as any;
  const comments = new CommentsService(prisma, workspace, audit, events, notifications);
  const triage = new TriageService(
    config,
    prisma,
    workspace,
    projects,
    tasks,
    undefined,
    membership,
  );
  const workspaces = new WorkspacesService(prisma, config, membership, {} as any, audit);
  const unreachable = {} as any;

  const module = await Test.createTestingModule({
    imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
    controllers: [
      ProjectsController,
      ProjectMembersController,
      TasksController,
      DocumentsController,
      CommentsController,
      TriageController,
      WorkspacesController,
      // Deny-list controllers over empty services.
      WorkspaceInvitationsController,
      AuditController,
      ReportingController,
      CapacityController,
      OrganizationsController,
      ContactsController,
      AutomationsController,
      CustomFieldsController,
      DashboardController,
      BillingController,
      BillingRatesController,
      ReportsController,
      TimeEntriesController,
    ],
    providers: [
      JwtStrategy,
      JwtAuthGuard,
      RolesGuard,
      WorkspaceMembershipGuard,
      WorkspaceMutationGuard,
      FederationActorGuard,
      TimeTrackingEnabledGuard,
      InvitationSessionGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: ProjectsService, useValue: projects },
      { provide: ProjectMembersService, useValue: projectMembers },
      { provide: TasksService, useValue: tasks },
      { provide: DocumentsService, useValue: documents },
      { provide: CommentsService, useValue: comments },
      { provide: TriageService, useValue: triage },
      { provide: WorkspacesService, useValue: workspaces },
      { provide: WorkspaceInvitationsService, useValue: unreachable },
      { provide: AuditService, useValue: unreachable },
      { provide: ReportingService, useValue: unreachable },
      { provide: CapacityService, useValue: unreachable },
      { provide: OrganizationsService, useValue: unreachable },
      { provide: ContactsService, useValue: unreachable },
      { provide: AutomationsService, useValue: unreachable },
      { provide: CustomFieldsService, useValue: unreachable },
      { provide: DashboardService, useValue: unreachable },
      { provide: BillableRollupService, useValue: unreachable },
      { provide: BillingRateService, useValue: unreachable },
      { provide: ReportsService, useValue: unreachable },
      { provide: TimeEntryService, useValue: unreachable },
      { provide: TimerService, useValue: unreachable },
      { provide: AuthService, useValue: auth },
      { provide: ConfigService, useValue: config },
      { provide: MembershipService, useValue: membership },
      { provide: WorkspaceContextService, useValue: workspace },
      // The global chain, in the order AppModule registers it.
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: WorkspaceMembershipGuard },
      { provide: APP_GUARD, useClass: GuestAccessGuard },
      { provide: APP_INTERCEPTOR, useClass: GuestViewInterceptor },
    ],
  }).compile();

  const app = module.createNestApplication();
  app.use(webAppSessionContext);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  // main.ts registers this one with useGlobalInterceptors.
  app.useGlobalInterceptors(new PublicUserInterceptor());
  await app.init();

  const toolsFor = (workspaceId: string) =>
    new ProjectOpsTools(
      prisma,
      minio,
      { log: () => undefined, warn: () => undefined, error: () => undefined } as any,
      projects,
      triage,
      undefined,
      null,
      workspace,
      events,
      undefined,
      undefined,
      workspaceId,
    );

  return { app, jwt, membership, workspace, projects, tasks, triage, toolsFor };
}
