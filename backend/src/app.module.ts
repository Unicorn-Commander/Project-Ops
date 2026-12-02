import { InternalApprovalsModule } from './internal-approvals/internal-approvals.module';
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';

import { validateEnv } from './config/env.validation';
import { THROTTLER_TIERS } from './config/throttler.config';
import { cronEnabled } from './common/workspace/feature-flags';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from './common/workspace/workspace-membership.guard';
import { GuestAccessGuard } from './common/workspace/guest-access.guard';
import { GuestViewInterceptor } from './common/workspace/guest-view.interceptor';
import { MembershipService } from './common/workspace/membership.service';
import { PrincipalThrottlerGuard } from './common/guards/principal-throttler.guard';

// Core modules
import { PrismaModule } from './prisma/prisma.module';
import { RegistryModule } from './common/registry/registry.module';
import { AuthModule } from './auth/auth.module';
import { OAuthDiscoveryModule } from './auth/oauth-discovery/oauth-discovery.module';
import { UsersModule } from './users/users.module';
import { ProjectsModule } from './projects/projects.module';
import { ContactsModule } from './contacts/contacts.module';
import { ClientPortalModule } from './client-portal/client-portal.module';
import { DocumentsModule } from './documents/documents.module';
import { CommentsModule } from './comments/comments.module';
import { AuditModule } from './audit/audit.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { HealthModule } from './health/health.module';
import { WebSocketModule } from './websocket/websocket.module';
import { EmailModule } from './email/email.module';
import { TasksModule } from './tasks/tasks.module';
import { TriageModule } from './triage/triage.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { McpModule } from './mcp/mcp.module';
import { AssistantModule } from './assistant/assistant.module';
import { TimeTrackingModule } from './time-tracking/time-tracking.module';
import { WorkspacesModule } from './workspaces/workspaces.module';
import { NotificationsModule } from './notifications/notifications.module';
import { SavedViewsModule } from './saved-views/saved-views.module';
// Wave 2 modules
import { CustomFieldsModule } from './custom-fields/custom-fields.module';
import { AutomationsModule } from './automations/automations.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { CapacityModule } from './capacity/capacity.module';
import { ReportingModule } from './reporting/reporting.module';
import { AgentsModule } from './agents/agents.module';
// Quotes & Proposals seam (QUOTES-CONTRACT-v1 §3): Customer-Ops → Project-Ops
// federation ingress + the Quote panel (read-through, degrade-clean).
import { QuotesModule } from './quotes/quotes.module';
import { ProvisioningModule } from './provisioning/provisioning.module';
import { HomeSummaryModule } from './home-summary/home-summary.module';
import { SelfSignupDisabledMiddleware } from './auth/self-signup.middleware';

@Module({
  imports: [
    // Configuration. `validate` runs once at boot and aborts startup on a
    // missing/weak required var (item 3: JWT_SECRET + EMAIL_ENCRYPTION_KEY are
    // fail-closed in production). See src/config/env.validation.ts.
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      validate: validateEnv,
    }),

    // Rate limiting — sane named tiers (short/long human default + a present-
    // but-looser `mcp` tier for the agent surface). See config/throttler.config.ts
    // for the policy rationale. Per-route @Throttle overrides (auth/login, etc.)
    // keep tightening the `short` tier where it matters.
    ThrottlerModule.forRoot(THROTTLER_TIERS),

    // Event emitter for internal events
    EventEmitterModule.forRoot(),

    // Scheduled tasks. F92: gated on CRON_ENABLED (default ON, so an unset
    // value is unchanged) so a multi-replica deployment can run every replica
    // WITHOUT the crons except one. @nestjs/schedule registers a global CronJob
    // factory; when the flag is off the module is omitted from the imports so
    // no crons are registered on that replica.
    ...(cronEnabled() ? [ScheduleModule.forRoot()] : []),

    // Core modules
    PrismaModule,
    InternalApprovalsModule,
    // uc-registry client (Phase E). @Global, inert while UC_REGISTRY_URL unset.
    RegistryModule,
    AuthModule,
    OAuthDiscoveryModule,
    UsersModule,
    ProjectsModule,
    ContactsModule,
    ClientPortalModule,
    DocumentsModule,
    CommentsModule,
    AuditModule,
    DashboardModule,
    HealthModule,
    WebSocketModule,
    EmailModule,
    TasksModule,
    TriageModule,
    OrganizationsModule,
    McpModule,
    AssistantModule,
    TimeTrackingModule,
    WorkspacesModule,
    NotificationsModule,
    SavedViewsModule,
    CustomFieldsModule,
    AutomationsModule,
    WebhooksModule,
    CapacityModule,
    ReportingModule,
    AgentsModule,
    QuotesModule,
    ProvisioningModule,
    HomeSummaryModule,
  ],
  providers: [
    // MembershipService is needed to construct the GLOBAL WorkspaceMembershipGuard
    // in this module's injection context. It is otherwise a per-feature-module
    // provider (PrismaService + ConfigService are both @Global, so this resolves
    // cleanly). Inert while PROJECT_OPS_TENANCY_ENABLED is off.
    MembershipService,

    // Global guard chain. Order matters: NestJS runs global guards in
    // declaration order, BEFORE any controller/route guard
    // (`globalGuards.concat(scopedGuards)`).
    //
    //   1. JwtAuthGuard              — authenticate by default. Routes opt out
    //                                  with @Public() (login, SSO, signup,
    //                                  health, version). Populates req.user so
    //                                  the throttler and membership guard below
    //                                  can resolve the verified principal.
    //   2. PrincipalThrottlerGuard  — rate-limit by PAT/user when authenticated,
    //                                  otherwise by a trusted client IP.
    //   3. WorkspaceMembershipGuard  — membership-gate by default so a new
    //                                  controller can't silently skip the 403.
    //                                  Routes opt out with @SkipWorkspaceMembership().
    //                                  Membership checks are inert while tenancy is OFF.
    //                                  Suspended, archived, and deleting workspaces
    //                                  refuse every non-personal request (reads too).
    //   4. GuestAccessGuard          — default deny for a workspace GUEST: only
    //                                  routes marked @GuestAccess() answer one,
    //                                  and a guest write is checked against the
    //                                  guest's role on the target project. Must
    //                                  run after 3, which resolves req.workspaceId.
    //                                  Reads one membership row; a no-op for
    //                                  every caller who is not a GUEST.
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: PrincipalThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: WorkspaceMembershipGuard,
    },
    {
      provide: APP_GUARD,
      useClass: GuestAccessGuard,
    },
    // Strips addresses and money from what a GUEST receives on a
    // project-scoped route. Does nothing for any other caller.
    {
      provide: APP_INTERCEPTOR,
      useClass: GuestViewInterceptor,
    },
    SelfSignupDisabledMiddleware,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // No-op while SELF_SIGNUP_DISABLED is off (the default).
    consumer.apply(SelfSignupDisabledMiddleware).forRoutes('*');
  }
}
