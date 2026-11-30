import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PassportModule } from '@nestjs/passport';
import { APP_GUARD } from '@nestjs/core';
import request from 'supertest';
import { User } from '@prisma/client';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { BillingController } from '../../../src/time-tracking/billing/billing.controller';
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
import { TimeEntriesController } from '../../../src/time-tracking/time-entries.controller';
import { TimeEntryService } from '../../../src/time-tracking/time-entry.service';
import { TimerService } from '../../../src/time-tracking/timer.service';
import { TimesheetsController } from '../../../src/time-tracking/timesheets.controller';
import { TimesheetService } from '../../../src/time-tracking/timesheet.service';
import { BillingRatesController } from '../../../src/time-tracking/billing-rates.controller';
import { BillingRateService } from '../../../src/time-tracking/billing-rate.service';
import { TimeTrackingEnabledGuard } from '../../../src/common/workspace/time-tracking-enabled.guard';
import { OrganizationsController } from '../../../src/organizations/organizations.controller';
import { OrganizationsService } from '../../../src/organizations/organizations.service';
import { AutomationsController } from '../../../src/automations/automations.controller';
import { AutomationsService } from '../../../src/automations/automations.service';
import { AutomationContext } from '../../../src/automations/automation-context';
import { TasksService } from '../../../src/tasks/tasks.service';
import { NotificationsService } from '../../../src/notifications/notifications.service';
import { EmailService } from '../../../src/email/email.service';
import { CustomFieldsController } from '../../../src/custom-fields/custom-fields.controller';
import { CustomFieldsService } from '../../../src/custom-fields/custom-fields.service';
import { AuditService } from '../../../src/audit/audit.service';
import { AuthService } from '../../../src/auth/auth.service';
import { UsersService } from '../../../src/users/users.service';
import { AgentActorService } from '../../../src/auth/agent-actor.service';
import { JwtStrategy } from '../../../src/auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../../src/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../src/common/guards/roles.guard';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { WorkspaceMembershipGuard } from '../../../src/common/workspace/workspace-membership.guard';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { Iso1App, Iso1Fixture, OTHER, cleanupIso1Fixture } from '../iso1/iso1.harness';

export const ISO2_JWT_SECRET = 'iso2-test-secret';

/**
 * Task ISO-2 harness: the iso1 app (two workspaces, real guard chain, real
 * services on the non-bypass application role) plus the REST controllers the
 * ISO-2 doors exercise — billing, time-entries, timesheets, billing-rates,
 * organizations, automations, custom-fields. One shared app instance serves
 * every ISO-2 test file; the MCP tools come from the iso1 app as in ISO-1.
 */
export interface Iso2App {
  iso: Iso1App;
  app: INestApplication;
  jwt: JwtService;
  ao: AccountingOpsPort;
}

export async function buildIso2App(
  prisma: PrismaService,
  iso: Iso1App,
  shared?: {
    config: ConfigService;
    membership: MembershipService;
    workspace: WorkspaceContextService;
    audit: AuditService;
    users: UsersService;
    auth: AuthService;
    agentActors: AgentActorService;
    minio: unknown;
    events: unknown;
  },
): Promise<Iso2App> {
  const config =
    shared?.config ??
    new ConfigService({
      JWT_SECRET: ISO2_JWT_SECRET,
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
      TIME_TRACKING_ENABLED: 'true',
      AUTOMATION_MAX_DEPTH: '1',
      ALLOW_OVERLAPPING_ENTRIES: 'true',
      NODE_ENV: 'test',
    });
  const membership = shared?.membership ?? new MembershipService(prisma, config);
  const workspace = shared?.workspace ?? new WorkspaceContextService(config, prisma, membership);
  const audit = shared?.audit ?? new AuditService(prisma, workspace);
  const users = shared?.users ?? new UsersService(prisma);
  const jwt = new JwtService({ secret: ISO2_JWT_SECRET });
  const auth =
    shared?.auth ??
    new AuthService(users, jwt, config, prisma, { sendEmail: jest.fn() } as any, membership);
  const agentActors =
    shared?.agentActors ?? new AgentActorService(config, prisma, membership, audit);
  // The ISO-2 billing positive control renders a real PDF (pdfkit) through the
  // real InvoicePdfService, so uploadObject has to take the buffer arguments
  // (key, body, size, metadata) the service actually passes.
  const minio = shared?.minio ?? {
    getPresignedDownloadUrl: jest.fn(
      async (key: string) => `https://files.fixture.example/${encodeURIComponent(key)}`,
    ),
    uploadObject: jest.fn(
      async (_key: string, _body: Buffer, _size: number, _meta?: Record<string, string>) =>
        undefined,
    ),
    getBucketName: jest.fn(() => 'fixture'),
  };
  const events = shared?.events ?? ({ emit: jest.fn() } as any);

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
  const ao: AccountingOpsPort = {
    // The fixture AO port is not live (the rollup then returns the stable
    // DRAFT_ONLY preview path); tests that need a live port flip this.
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
  const rateService = new BillingRateService(prisma, audit, workspace);
  const orgService = new OrganizationsService(prisma, workspace);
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
  const automationService = new AutomationsService(
    workspace,
    config,
    tasksService,
    notificationsService,
    new AutomationContext(),
  );
  const cfService = new CustomFieldsService(prisma, workspace, audit);

  const module = await Test.createTestingModule({
    imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
    controllers: [
      BillingController,
      TimeEntriesController,
      TimesheetsController,
      BillingRatesController,
      OrganizationsController,
      AutomationsController,
      CustomFieldsController,
    ],
    providers: [
      JwtStrategy,
      JwtAuthGuard,
      RolesGuard,
      WorkspaceMembershipGuard,
      TimeTrackingEnabledGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: AuditService, useValue: audit },
      { provide: AuthService, useValue: auth },
      { provide: AgentActorService, useValue: agentActors },
      { provide: UsersService, useValue: users },
      { provide: ConfigService, useValue: config },
      { provide: MembershipService, useValue: membership },
      { provide: WorkspaceContextService, useValue: workspace },
      { provide: BillableRollupService, useValue: rollupService },
      { provide: ACCOUNTING_OPS_PORT, useValue: ao },
      { provide: TimeEntryService, useValue: timeEntryService },
      { provide: TimerService, useValue: timerService },
      { provide: TimesheetService, useValue: timesheetService },
      { provide: ReportsService, useValue: reportsService },
      { provide: BillingRateService, useValue: rateService },
      { provide: OrganizationsService, useValue: orgService },
      { provide: EmailService, useValue: emailService },
      { provide: TasksService, useValue: tasksService },
      { provide: NotificationsService, useValue: notificationsService },
      { provide: AutomationsService, useValue: automationService },
      { provide: CustomFieldsService, useValue: cfService },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: WorkspaceMembershipGuard },
    ],
  }).compile();

  const app = module.createNestApplication();
  // Mirror main.ts's global ValidationPipe (whitelist + transform): without
  // it an invalid enum string in a POST body sails straight to Prisma and
  // 500s instead of being rejected at the door.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      // No implicit conversion: with it, class-validator sees the raw JSON
      // types and the custom array validators (IsAutomationActionArray,
      // IsAutomationConditionArray) fail on well-formed bodies, turning
      // the 201 positive controls into 400s.
    }),
  );
  await app.init();

  return { iso, app, jwt, ao };
}

export const iso2Token = (jwt: JwtService, user: User) =>
  jwt.sign({ sub: user.id, email: user.email }, { expiresIn: '1h' });

export const iso2Call = (
  iso2: Iso2App,
  user: User,
  workspaceId: string,
  method: 'get' | 'post' | 'patch' | 'delete',
  path: string,
  body?: unknown,
) => {
  const req = request(iso2.app.getHttpServer())
    [method](path)
    .set('Authorization', `Bearer ${iso2Token(iso2.jwt, user)}`)
    .set('X-Workspace-Id', workspaceId);
  return body === undefined ? req : req.send(body as object);
};

export interface Iso2Fixture {
  f: Iso1Fixture;
  // B-side objects every ISO-2 door addresses; all carry the OTHER marker.
  entryB: { id: string; workspaceId: string; approvalStatus: string };
  entryA: { id: string; workspaceId: string; approvalStatus: string };
  billedEntryB: { id: string; invoiceRef: string; projectId: string };
  billedEntryA: { id: string; invoiceRef: string };
  periodB: { id: string; status: string };
  submittedEntryB: { id: string; approvalStatus: string };
  submittedEntryA: { id: string; approvalStatus: string };
  draftEntryB: { id: string; approvalStatus: string };
  draftEntryA: { id: string; approvalStatus: string };
  /**
   * A-only entries in weeks no other test touches, so the timesheet
   * positive controls are independent of each other (a control that
   * reuses an entry another control already moved would change the
   * week's draft/submitted counts and break its own assertion).
   */
  rejectEntryA: { id: string; approvalStatus: string; week: string };
  submitEntryA: { id: string; approvalStatus: string; week: string };
  rateB: { id: string; billRate: string };
  rateA: { id: string; billRate: string };
  orgB: { id: string; name: string };
  orgA: { id: string; name: string };
  ruleB: { id: string; name: string; enabled: boolean };
  ruleA: { id: string; name: string; enabled: boolean };
  cfB: { id: string; key: string; label: string };
  cfA: { id: string; key: string; label: string };
  contactB: { id: string };
  contactA: { id: string };
}

export async function createIso2Fixture(
  admin: import('@prisma/client').PrismaClient,
  f: Iso1Fixture,
): Promise<Iso2Fixture> {
  const makeEntry = (
    ws: string,
    userId: string,
    projectId: string,
    extra: Record<string, unknown>,
    start = new Date('2026-11-02T09:00:00Z'),
  ) =>
    admin.timeEntry.create({
      data: {
        workspaceId: ws,
        userId,
        projectId,
        description: `entry ${ws === f.wsB ? OTHER : 'A'}`,
        startedAt: start,
        endedAt: new Date(start.getTime() + 3600000),
        durationSeconds: 3600,
        ...extra,
      },
    });

  const [entryB, entryA] = await Promise.all([
    makeEntry(f.wsB, f.managerB.id, f.projectB.id, {
      approvalStatus: 'APPROVED',
      lockedAt: new Date(),
      billRateApplied: '200',
      billableAmount: '50',
      roundingAppliedSeconds: 3600,
    }),
    makeEntry(f.wsA, f.managerA.id, f.projectA.id, {
      approvalStatus: 'APPROVED',
      lockedAt: new Date(),
      billRateApplied: '150',
      billableAmount: '37.50',
      roundingAppliedSeconds: 3600,
    }),
  ]);

  const [billedEntryB, billedEntryA] = await Promise.all([
    makeEntry(f.wsB, f.managerB.id, f.projectB.id, {
      approvalStatus: 'APPROVED',
      billed: true,
      invoiceRef: 'ao-inv-B-1',
    }),
    makeEntry(f.wsA, f.managerA.id, f.projectA.id, {
      approvalStatus: 'APPROVED',
      billed: true,
      invoiceRef: 'ao-inv-A-1',
    }),
  ]);

  const weekStart = new Date('2026-11-02T00:00:00Z');
  const weekEnd = new Date('2026-11-08T00:00:00Z');
  const makePeriod = (ws: string, userId: string) =>
    admin.timesheetPeriod.create({
      data: {
        workspaceId: ws,
        userId,
        periodStart: weekStart,
        periodEnd: weekEnd,
        status: 'SUBMITTED',
        submittedAt: new Date('2026-11-02T12:00:00Z'),
      },
    });
  const [periodB, periodA] = await Promise.all([
    makePeriod(f.wsB, f.managerB.id),
    makePeriod(f.wsA, f.managerA.id),
  ]);

  const [submittedEntryB, submittedEntryA] = await Promise.all([
    makeEntry(f.wsB, f.managerB.id, f.projectB.id, {
      approvalStatus: 'SUBMITTED',
      timesheetPeriodId: periodB.id,
    }),
    makeEntry(f.wsA, f.managerA.id, f.projectA.id, {
      approvalStatus: 'SUBMITTED',
      timesheetPeriodId: periodA.id,
    }),
  ]);

  const [draftEntryB, draftEntryA] = await Promise.all([
    makeEntry(f.wsB, f.managerB.id, f.projectB.id, { approvalStatus: 'DRAFT' }),
    makeEntry(f.wsA, f.managerA.id, f.projectA.id, { approvalStatus: 'DRAFT' }),
  ]);

  // Control-only entries in their own weeks: the reject control needs a
  // SUBMITTED entry (it must not reuse submittedEntryA, which the approve
  // test in the suite already approves), and the submit control needs a
  // DRAFT entry in a week where no other test submits anything.
  const [rejectEntryA, submitEntryA] = await Promise.all([
    makeEntry(
      f.wsA,
      f.managerA.id,
      f.projectA.id,
      { approvalStatus: 'SUBMITTED' },
      new Date('2026-11-09T09:00:00Z'),
    ),
    makeEntry(
      f.wsA,
      f.managerA.id,
      f.projectA.id,
      { approvalStatus: 'DRAFT' },
      new Date('2026-11-16T09:00:00Z'),
    ),
  ]);

  const makeRate = (ws: string, userId: string, projectId: string, billRate: number) =>
    admin.billingRate.create({
      data: {
        workspaceId: ws,
        scopeType: 'PROJECT',
        userId: null,
        projectId,
        billRate,
        costRate: billRate / 2,
        currency: 'USD',
        createdById: userId,
      },
    });
  const [rateB, rateA] = await Promise.all([
    makeRate(f.wsB, f.managerB.id, f.projectB.id, 200),
    makeRate(f.wsA, f.managerA.id, f.projectA.id, 150),
  ]);

  const [orgB, orgA] = await Promise.all([
    admin.organization.create({
      data: {
        workspaceId: f.wsB,
        name: `${OTHER} org`,
        type: 'BUSINESS',
        createdById: f.managerB.id,
      },
    }),
    admin.organization.create({
      data: {
        workspaceId: f.wsA,
        name: 'ISO-2 A org',
        type: 'BUSINESS',
        createdById: f.managerA.id,
      },
    }),
  ]);

  const [ruleB, ruleA] = await Promise.all([
    admin.automationRule.create({
      data: {
        workspaceId: f.wsB,
        name: `${OTHER} rule`,
        enabled: true,
        trigger: 'TASK_STATUS_CHANGED',
        conditions: [],
        actions: [{ type: 'set_status', params: { status: 'IN_PROGRESS' } }],
        createdById: f.managerB.id,
      },
    }),
    admin.automationRule.create({
      data: {
        workspaceId: f.wsA,
        name: 'ISO-2 A rule',
        enabled: true,
        trigger: 'TASK_STATUS_CHANGED',
        conditions: [],
        actions: [{ type: 'set_status', params: { status: 'IN_PROGRESS' } }],
        createdById: f.managerA.id,
      },
    }),
  ]);

  const [cfB, cfA] = await Promise.all([
    admin.customFieldDefinition.create({
      data: {
        workspaceId: f.wsB,
        entity: 'TASK',
        key: 'other_field',
        label: `${OTHER} field`,
        type: 'TEXT',
        createdById: f.managerB.id,
      },
    }),
    admin.customFieldDefinition.create({
      data: {
        workspaceId: f.wsA,
        entity: 'TASK',
        key: 'a_field',
        label: 'A field',
        type: 'TEXT',
        createdById: f.managerA.id,
      },
    }),
  ]);

  const [contactB, contactA] = await Promise.all([
    admin.contact.create({
      data: {
        workspaceId: f.wsB,
        firstName: 'ZZ',
        lastName: 'Other',
        email: `other-${f.wsB}@iso2.example.com`,
        createdById: f.managerB.id,
      },
    }),
    admin.contact.create({
      data: {
        workspaceId: f.wsA,
        firstName: 'A',
        lastName: 'Client',
        email: `client-${f.wsA}@iso2.example.com`,
        createdById: f.managerA.id,
      },
    }),
  ]);

  return {
    f,
    entryB: { id: entryB.id, workspaceId: f.wsB, approvalStatus: entryB.approvalStatus },
    entryA: { id: entryA.id, workspaceId: f.wsA, approvalStatus: entryA.approvalStatus },
    billedEntryB: {
      id: billedEntryB.id,
      invoiceRef: billedEntryB.invoiceRef!,
      projectId: f.projectB.id,
    },
    billedEntryA: { id: billedEntryA.id, invoiceRef: billedEntryA.invoiceRef! },
    periodB: { id: periodB.id, status: periodB.status },
    submittedEntryB: { id: submittedEntryB.id, approvalStatus: submittedEntryB.approvalStatus },
    submittedEntryA: { id: submittedEntryA.id, approvalStatus: submittedEntryA.approvalStatus },
    draftEntryB: { id: draftEntryB.id, approvalStatus: draftEntryB.approvalStatus },
    draftEntryA: { id: draftEntryA.id, approvalStatus: draftEntryA.approvalStatus },
    rejectEntryA: {
      id: rejectEntryA.id,
      approvalStatus: rejectEntryA.approvalStatus,
      week: '2026-11-09T00:00:00Z',
    },
    submitEntryA: {
      id: submitEntryA.id,
      approvalStatus: submitEntryA.approvalStatus,
      week: '2026-11-16T00:00:00Z',
    },
    rateB: { id: rateB.id, billRate: rateB.billRate.toString() },
    rateA: { id: rateA.id, billRate: rateA.billRate.toString() },
    orgB: { id: orgB.id, name: orgB.name },
    orgA: { id: orgA.id, name: orgA.name },
    ruleB: { id: ruleB.id, name: ruleB.name, enabled: ruleB.enabled },
    ruleA: { id: ruleA.id, name: ruleA.name, enabled: ruleA.enabled },
    cfB: { id: cfB.id, key: cfB.key, label: cfB.label },
    cfA: { id: cfA.id, key: cfA.key, label: cfA.label },
    contactB: { id: contactB.id },
    contactA: { id: contactA.id },
  };
}

export async function cleanupIso2Fixture(
  admin: import('@prisma/client').PrismaClient,
  fx: Iso2Fixture,
): Promise<void> {
  await cleanupIso1Fixture(admin, fx.f);
}
