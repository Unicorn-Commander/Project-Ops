import { TimesheetService } from '../../../src/time-tracking/timesheet.service';
import { TriageController } from '../../../src/triage/triage.controller';
import { TriageService } from '../../../src/triage/triage.service';
import { ClientPortalController } from '../../../src/client-portal/client-portal.controller';
import { ApprovalsService } from '../../../src/client-portal/approvals/approvals.service';
import { PatController } from '../../../src/auth/pat/pat.controller';
import { io, Socket as ClientSocket } from 'socket.io-client';
import { RealtimeGateway } from '../../../src/websocket/realtime.gateway';
import { ClientPortalService } from '../../../src/client-portal/client-portal.service';
import { WorkspaceContextService } from '../../../src/common/workspace/workspace-context.service';
import { ProjectsController } from '../../../src/projects/projects.controller';
import { ProjectsService } from '../../../src/projects/projects.service';
import { TasksController } from '../../../src/tasks/tasks.controller';
import { TasksService } from '../../../src/tasks/tasks.service';
import { TimeEntriesController } from '../../../src/time-tracking/time-entries.controller';
import { TimeEntryService } from '../../../src/time-tracking/time-entry.service';
import { TimerService } from '../../../src/time-tracking/timer.service';
import { McpController } from '../../../src/mcp/mcp.controller';
import { McpService } from '../../../src/mcp/mcp.service';
import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { WorkspacesController } from '../../../src/workspaces/workspaces.controller';
import { WorkspacesService } from '../../../src/workspaces/workspaces.service';
import { randomUUID, createHash, generateKeyPairSync } from 'crypto';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Prisma, PrismaClient, User, UserRole, WorkspaceRole } from '@prisma/client';
import request from 'supertest';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { UsersService } from '../../../src/users/users.service';
import { AuthController } from '../../../src/auth/auth.controller';
import { AuthService } from '../../../src/auth/auth.service';
import { JwtStrategy } from '../../../src/auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../../src/auth/guards/jwt-auth.guard';
import { requestContext, webAppSessionContext } from '../../../src/auth/web-app-session';
import { PatService } from '../../../src/auth/pat/pat.service';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { __resetAccessListCacheForTests } from '../../../src/auth/access-list';
import { WorkspaceMembershipGuard } from '../../../src/common/workspace/workspace-membership.guard';
import { WorkspaceInvitationsController } from '../../../src/workspaces/workspace-invitations.controller';
import { WorkspaceInvitationsService } from '../../../src/workspaces/workspace-invitations.service';
import { ProvisioningService } from '../../../src/provisioning/provisioning.service';
import { revokeOtherMemberships } from '../../../scripts/seed-revoke-other-memberships';

// POREM-R6-F1: the operator-runbook test below pulls SQL out of a markdown
// runbook and runs it on a WRITABLE admin (superuser) connection. Two guards
// keep it from ever touching a real database: (a) the admin database must be a
// recognised disposable one, checked before any connection is opened; (b) every
// extracted statement must match one of the runbook's own shapes, each bound to
// the fixture workspace and person, checked before anything executes.

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
const reEscape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The disposable-database markers this suite accepts. CI provisions a throwaway
// postgres:17 service container whose database is POSTGRES_DB=project_ops
// (.github/workflows/ci.yml), and the local gate (tests/integration/rls/run.sh)
// uses the same name in a throwaway container; a name ending in `_test` is also
// accepted for an ad-hoc disposable database. Anything else is refused.
//
// PO-REMOVE-T1-2: `project_ops` is ALSO the dogfood and production database
// name, so the bare name is no longer proof of disposability. The exact name is
// accepted ONLY when the CI-only marker PO_DISPOSABLE_DB=1 is set (exported by
// the CI step and run.sh, never by an operator pointing the suite at a real
// host). A `_test` suffix is itself an explicit disposable marker and still
// passes without it.
const DISPOSABLE_DB_EXACT = new Set(['project_ops']);
const DISPOSABLE_DB_SUFFIX = '_test';
const DISPOSABLE_DB_MARKER = 'PO_DISPOSABLE_DB';

function adminDatabaseName(url: string): string {
  // postgresql://user:REMOVED@host:port/DBNAME?params  ->  DBNAME
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]*\/([^?#]*)/i.exec(url);
  return m ? decodeURIComponent(m[1]) : '';
}

function assertDisposableAdminDatabase(url: string): void {
  const name = adminDatabaseName(url);
  const markerSet = process.env[DISPOSABLE_DB_MARKER] === '1';
  const ok = name.endsWith(DISPOSABLE_DB_SUFFIX) || (DISPOSABLE_DB_EXACT.has(name) && markerSet);
  if (!ok) {
    throw new Error(
      `Refusing to run the runbook suite: the admin database ${JSON.stringify(name)} is not a ` +
        `recognised disposable database. A name ending in "${DISPOSABLE_DB_SUFFIX}" is accepted; ` +
        `the shared name "${[...DISPOSABLE_DB_EXACT].join('", "')}" (also used by dogfood and ` +
        `production) is accepted ONLY with the CI-only marker ${DISPOSABLE_DB_MARKER}=1. Point ` +
        `INVITATION_ADMIN_DATABASE_URL at a throwaway database.`,
    );
  }
}

type RunbookBindings = { ws: string; user: string; sub: string; email: string };

// Pull the SQL statements out of a runbook block, substitute the named
// parameters with the fixture's literal values, and drop comments / BEGIN /
// COMMIT so each remaining string is one executable statement.
function extractRunbookStatements(block: string, b: RunbookBindings): string[] {
  return block
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .replace(/:workspace_id\b/g, quote(b.ws))
    .replace(/:user_id\b/g, quote(b.user))
    .replace(/:keycloak_sub\b/g, quote(b.sub))
    .replace(/:email\b/g, quote(b.email.toUpperCase()))
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));
}

// Reject anything that is not one of the runbook's own statement shapes, each
// bound to the fixture workspace id and person. A statement that fails here is
// never executed. This is what stops a runbook edit that drops a WHERE (or adds
// a DELETE / DROP) from running unchecked against the writable admin connection.
// The WHERE clause is the whole predicate that bounds a statement to the
// fixture. PO-REMOVE-T1-3: matching the bound literals as SUBSTRINGS let a
// statement like `... WHERE "workspaceId" = :ws AND "userKey" IN (...) OR true`
// pass, because the bound literals were still present somewhere even though the
// `OR true` made the predicate match every row. Extract the clause (dropping a
// trailing FOR UPDATE lock) so it can be matched ANCHORED — nothing may precede
// or follow the expected predicate.
function whereClauseOf(s: string): string | null {
  const body = s.replace(/ FOR UPDATE$/, '').trim();
  const i = body.indexOf(' WHERE ');
  if (i < 0) return null;
  return body.slice(i + ' WHERE '.length).trim();
}

function assertRunbookStatementAllowed(raw: string, b: RunbookBindings): void {
  const s = raw.replace(/\s+/g, ' ').trim();
  const wsLit = quote(b.ws);
  const userLit = quote(b.user);
  const subLit = quote(b.sub);
  const emailLit = quote(b.email.toUpperCase());
  const test = (re: RegExp) => re.test(s);
  // Anchored whole-clause WHERE shapes. `^...$` is what stops ` OR true` or a
  // trailing extra predicate from riding on the bound literals.
  const wsEq = `"workspaceId"\\s*=\\s*${reEscape(wsLit)}`;
  const userIn = `"userKey"\\s+IN\\s*\\(\\s*${reEscape(userLit)},\\s*${reEscape(subLit)}\\s*\\)`;
  const subEq = `"userKey"\\s*=\\s*${reEscape(subLit)}`;
  const membershipWhere = new RegExp(`^${wsEq}\\s+AND\\s+(?:${userIn}|${subEq})$`);
  const patWhere = new RegExp(
    `^"userId"\\s*=\\s*${reEscape(userLit)}\\s+AND\\s+"revokedAt"\\s+IS\\s+NULL$`,
  );
  const invitationWhere = new RegExp(
    `^${wsEq}\\s+AND\\s+"email"\\s*=\\s*lower\\(${reEscape(emailLit)}\\)\\s+AND\\s+"status"\\s*=\\s*'pending'$`,
  );
  const whereIs = (re: RegExp): boolean => {
    const w = whereClauseOf(s);
    return w !== null && re.test(w);
  };
  const fail = (why: string): never => {
    throw new Error(`runbook statement rejected (${why}): ${s.slice(0, 120)}`);
  };

  // 1. revoke the person's still-live personal access tokens.
  if (/^UPDATE "personal_access_tokens" SET "revokedAt" = CURRENT_TIMESTAMP WHERE /.test(s)) {
    if (!whereIs(patWhere))
      fail('PAT revoke WHERE not bound to the fixture person + un-revoked only');
    return;
  }
  // 2. lock the membership row(s) before stamping.
  if (/^SELECT "userKey" FROM "memberships" WHERE /.test(s)) {
    if (!/ FOR UPDATE$/.test(s)) fail('membership lock must be FOR UPDATE');
    if (!whereIs(membershipWhere))
      fail('membership lock WHERE not bound to the fixture workspace + person');
    return;
  }
  // 3. keep a REVOKED tombstone for the existing row(s).
  if (/^UPDATE "memberships" SET /.test(s)) {
    if (!test(/"status"\s*=\s*'REVOKED'/)) fail('memberships UPDATE must set status REVOKED');
    if (!/ WHERE /.test(s)) fail('memberships UPDATE must carry a WHERE');
    if (!whereIs(membershipWhere))
      fail('memberships UPDATE WHERE not bound to the fixture workspace + person');
    return;
  }
  // 4. leave a stamped REVOKED tombstone when neither key had a row.
  if (/^INSERT INTO "memberships" /.test(s)) {
    if (!/ ON CONFLICT \("userKey", "workspaceId"\) DO UPDATE SET /.test(s))
      fail('membership INSERT must be ON CONFLICT ("userKey","workspaceId") DO UPDATE');
    if (!test(/"status"\s*=\s*'REVOKED'/)) fail('membership INSERT must insert REVOKED');
    if (!test(new RegExp(`VALUES\\s*\\(\\s*${reEscape(subLit)},\\s*${reEscape(wsLit)}[,\\s]`)))
      fail('membership INSERT not bound to the fixture person + workspace');
    return;
  }
  // 5. an invitation still pending for the person is not a way back.
  if (/^UPDATE "workspace_invitations" SET "status" = 'revoked' WHERE /.test(s)) {
    if (!whereIs(invitationWhere))
      fail('invitation revoke WHERE not bound to the fixture workspace + email + pending only');
    return;
  }
  fail('unrecognised statement shape');
}

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
// Guard (a): refuse to load this destructive suite against a non-disposable
// admin database, before any PrismaClient is constructed or connects.
if (adminUrl && appUrl) assertDisposableAdminDatabase(adminUrl);
const suite = adminUrl && appUrl ? describe : describe.skip;
suite('manual workspace invitations: real HTTP guards and non-BYPASSRLS PostgreSQL', () => {
  let app: INestApplication,
    admin: PrismaClient,
    prisma: PrismaService,
    auth: AuthService,
    membership: MembershipService,
    invites: WorkspaceInvitationsService,
    config: ConfigService,
    pat: PatService,
    workspace: WorkspaceContextService,
    mcp: McpService;
  const mail = jest.fn(() => {
    throw new Error('No outbound email permitted');
  });
  const jwt = new JwtService({
    secret: 'isolated-workspace-invite-test-only',
    signOptions: { expiresIn: '1h' },
  });
  let jwksServer: Server, realmIssuer: string, brigadeIssuer: string, privateKey: string;
  const previousBrigadeIssuers = process.env.BRIGADE_TRUSTED_ISSUERS;
  const signMachine = (claims: Record<string, unknown>) =>
    new JwtService().sign(claims, { privateKey, algorithm: 'RS256', keyid: 'fixture-only', expiresIn: '1h' });
  const email = () => `${randomUUID()}@workspace-invite.example`;
  const created: string[] = [];
  beforeAll(async () => {
    // Isolated JWKS exercises real signature validation; no live issuer/secret
    // and no AuthService identity mock on the federation path.
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture-only', alg: 'RS256', use: 'sig' };
    jwksServer = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const issuerBase = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}`;
    realmIssuer = `${issuerBase}/realms/uchub`;
    brigadeIssuer = `${issuerBase}/brigade`;
    process.env.BRIGADE_TRUSTED_ISSUERS = brigadeIssuer;
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();
    process.env.DATABASE_URL = appUrl!;
    prisma = new PrismaService();
    await prisma.$connect();
    config = new ConfigService({
      JWT_SECRET: 'isolated-workspace-invite-test-only',
      PO_SESSION_JWT_SECRET: 'isolated-web-session-test-only',
      KEYCLOAK_URL: issuerBase,
      KEYCLOAK_REALM: 'uchub',
      BRIGADE_TRUSTED_ISSUERS: brigadeIssuer,
      PROJECT_OPS_FEDERATION_ACTORS: 'meeting-ops',
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
    });
    membership = new MembershipService(prisma, config);
    auth = new AuthService(
      new UsersService(prisma),
      jwt,
      config,
      prisma,
      { sendEmail: mail } as any,
      membership,
    );
    invites = new WorkspaceInvitationsService(prisma);
    pat = new PatService(prisma, membership);
    workspace = new WorkspaceContextService(config, prisma, membership);
    const events = { emit: jest.fn() } as any;
    const projects = new ProjectsService(
      prisma,
      { log: jest.fn() } as any,
      workspace,
      events,
      undefined,
      membership,
    );
    const tasks = new TasksService(prisma, workspace, { sendEmail: mail } as any, config, events);
    const unused = {} as any;
    mcp = new McpService(
      prisma,
      unused,
      unused,
      workspace,
      unused,
      unused,
      unused,
      unused,
      unused,
      events,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      projects,
    );
    const module = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [
        WorkspaceInvitationsController,
        AuthController,
        WorkspacesController,
        ProjectsController,
        TasksController,
        TimeEntriesController,
        McpController,
        TriageController,
        ClientPortalController,
        PatController,
      ],
      providers: [
        JwtStrategy,
        { provide: ApprovalsService, useValue: {} },
        RealtimeGateway,
        { provide: JwtService, useValue: jwt },
        { provide: WorkspaceContextService, useValue: workspace },
        {
          provide: ClientPortalService,
          useValue: new ClientPortalService(
            workspace,
            { log: jest.fn() } as any,
            events,
            {} as any,
          ),
        },
        { provide: ProjectsService, useValue: projects },
        {
          provide: TriageService,
          useValue: new TriageService(config, prisma, workspace, projects, tasks),
        },
        { provide: TasksService, useValue: tasks },
        { provide: TimerService, useValue: unused },
        { provide: TimeEntryService, useValue: unused },
        { provide: McpService, useValue: mcp },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: WorkspaceMembershipGuard },
        { provide: AuthService, useValue: auth },
        { provide: ConfigService, useValue: config },
        { provide: PatService, useValue: pat },
        { provide: MembershipService, useValue: membership },
        { provide: WorkspaceInvitationsService, useValue: invites },
        {
          provide: WorkspacesService,
          useValue: new WorkspacesService(prisma, config, membership, {} as any, {} as any),
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.use(webAppSessionContext);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.use((req: any, _res: any, next: any) => {
      req.url = req.url.replace(/^\/api\/v1(?=\/)/, '');
      next();
    });
    app.enableCors({ origin: process.env.INVITATION_BROWSER_URL || 'http://127.0.0.1:55488' });
    await app.init();
    const roles = await prisma.$queryRaw<
      Array<{ rolbypassrls: boolean; rolsuper: boolean }>
    >`SELECT rolbypassrls,rolsuper FROM pg_roles WHERE rolname=current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });
  afterAll(async () => {
    if (previousBrigadeIssuers === undefined) delete process.env.BRIGADE_TRUSTED_ISSUERS;
    else process.env.BRIGADE_TRUSTED_ISSUERS = previousBrigadeIssuers;
    await new Promise<void>((resolve, reject) => jwksServer?.close((error) => error ? reject(error) : resolve()));
    expect(mail).not.toHaveBeenCalled();
    await app?.close();
    await admin.comment.deleteMany({ where: { workspaceId: { in: created } } });
    await admin.timeEntry.deleteMany({ where: { workspaceId: { in: created } } });
    await admin.task.deleteMany({ where: { workspaceId: { in: created } } });
    await admin.project.deleteMany({ where: { workspaceId: { in: created } } });
    await admin.contact.deleteMany({ where: { workspaceId: { in: created } } });
    await admin.workspace.deleteMany({ where: { id: { in: created } } });
    await admin.user.deleteMany({
      where: { email: { endsWith: '@workspace-invite.example', mode: 'insensitive' } },
    });
    await prisma.$disconnect();
    await admin.$disconnect();
  });
  async function fixture() {
    const e = email();
    const owner = await admin.user.create({
      data: {
        email: e,
        username: e,
        firstName: 'Fixture',
        lastName: 'Owner',
        keycloakId: randomUUID(),
        role: UserRole.STAFF,
      },
    });
    const ws = await admin.workspace.create({
      data: { id: randomUUID(), slug: randomUUID(), displayName: 'Isolated fixture' },
    });
    created.push(ws.id);
    await admin.membership.create({
      data: {
        userKey: owner.keycloakId!,
        workspaceId: ws.id,
        role: WorkspaceRole.OWNER,
        status: 'ACTIVE',
      },
    });
    return { owner, ws };
  }
  const token = (u: User, verified = true) =>
    jwt.sign({ sub: u.id, email: u.email, email_verified: verified, po_session: true }, { secret: 'isolated-web-session-test-only', expiresIn: '1h' });
  const asWebSession = <T>(fn: () => T): T =>
    requestContext.run({ request: { callerClass: 'H1' } as any }, fn);
  const post = (u: User, path: string, body: any, verified = true) =>
    request(app.getHttpServer())
      .post(path)
      .set('Authorization', 'Bearer ' + token(u, verified))
      .send(body);
  it('requires a web session for member writes while shared and sibling sessions can read projects', async () => {
    const f = await fixture();
    const endpoint = `/workspaces/${f.ws.id}/members`;
    const before = await admin.membership.count({ where: { workspaceId: f.ws.id } });
    const forged = jwt.sign(
      { sub: f.owner.id, email: f.owner.email, po_session: true },
      { expiresIn: '1h' },
    );
    const sibling = signMachine({
      iss: realmIssuer,
      sub: f.owner.keycloakId,
      email: f.owner.email,
      email_verified: true,
      sid: 'fixture-session',
      azp: 'meeting-ops-prod',
      aud: 'project-ops',
    });
    for (const credential of [forged, sibling]) {
      const denied = await request(app.getHttpServer())
        .post(endpoint)
        .set('Authorization', `Bearer ${credential}`)
        .set('X-Workspace-Id', f.ws.id)
        .send({ email: email() });
      expect(denied.status).toBe(403);
      expect(denied.body.message).toContain('only allowed from the Project-Ops web app');
      const read = await request(app.getHttpServer())
        .get('/projects')
        .set('Authorization', `Bearer ${credential}`)
        .set('X-Workspace-Id', f.ws.id);
      expect(read.status).toBe(200);
    }
    expect(await admin.membership.count({ where: { workspaceId: f.ws.id } })).toBe(before);
    expect((await post(f.owner, endpoint, { email: email() })).status).toBe(202);
  });
  async function proposal() {
    const f = await fixture();
    const invited = email();
    const response = await post(f.owner, `/workspaces/${f.ws.id}/invitations`, {
      email: invited,
      role: 'MEMBER',
    });
    expect(response.status).toBe(201);
    return { ...f, invited, invite: response.body };
  }
  async function login(e: string) {
    return auth.validateKeycloakUser(randomUUID(), { email: e, email_verified: true });
  }
  it('workspace managers list and count their workspace without an app-wide role promotion', async () => {
    const f = await fixture();
    const other = await fixture();
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { role: 'MANAGER' },
    });
    // A plain MEMBER of the other workspace: the project list shows a member
    // only what is assigned to them. (This fixture used VIEWER before task
    // ed38db55; a workspace VIEWER now reads every project, which
    // tests/integration/access/project-members.integration.test.ts proves.)
    await admin.membership.create({
      data: {
        userKey: f.owner.keycloakId!,
        workspaceId: other.ws.id,
        role: 'MEMBER',
        status: 'ACTIVE',
      },
    });
    await admin.project.createMany({
      data: [
        {
          title: 'Managed unassigned', clientName: 'Synthetic fixture',
          projectNumber: randomUUID(),
          workspaceId: f.ws.id,
          createdById: other.owner.id,
        },
        {
          title: 'Other unassigned', clientName: 'Synthetic fixture',
          projectNumber: randomUUID(),
          workspaceId: other.ws.id,
          createdById: other.owner.id,
        },
        {
          title: 'Other assigned', clientName: 'Synthetic fixture',
          projectNumber: randomUUID(),
          workspaceId: other.ws.id,
          createdById: other.owner.id,
          assignedToId: f.owner.id,
        },
      ],
    });
    const get = (path: string, ws: string) =>
      request(app.getHttpServer())
        .get(path)
        .set('Authorization', 'Bearer ' + token(f.owner))
        .set('X-Workspace-Id', ws);
    const managed = await get('/projects', f.ws.id);
    expect(managed.status).toBe(200);
    expect(managed.body.data.map((p: any) => p.title)).toEqual(['Managed unassigned']);
    const foreign = await get('/projects', other.ws.id);
    expect(foreign.body.data.map((p: any) => p.title)).toEqual(['Other assigned']);
    expect((await get('/projects/stats/status', f.ws.id)).body).toEqual({ NEW: 1 });
    expect((await get('/projects/stats/priority', f.ws.id)).body).toEqual({ MEDIUM: 1 });
    // Demoted to a plain MEMBER (VIEWER before task ed38db55, see above).
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { role: 'MEMBER' },
    });
    expect((await get('/projects', f.ws.id)).body.data).toEqual([]);
    expect((await get('/projects/stats/status', f.ws.id)).body).toEqual({});
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { role: 'MANAGER', status: 'SUSPENDED' },
    });
    expect((await get('/projects', f.ws.id)).status).toBe(403);
    expect(await membership.hasManagementRole(f.owner, f.ws.id)).toBe(false);
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { status: 'ACTIVE' },
    });
    await admin.workspace.update({ where: { id: f.ws.id }, data: { status: 'suspended' } });
    expect(await membership.hasManagementRole(f.owner, f.ws.id)).toBe(false);
    await admin.workspace.update({ where: { id: f.ws.id }, data: { status: 'active' } });
    await admin.user.update({ where: { id: f.owner.id }, data: { role: 'CLIENT' } });
    // Since the client-portal boundary (0dd649d) the internal project API
    // refuses the CLIENT app role outright; clients read through /client-portal.
    for (const wsId of [f.ws.id, other.ws.id]) {
      const refused = await get('/projects', wsId);
      expect(refused.status).toBe(403);
      expect(refused.body.data).toBeUndefined();
    }
    await admin.user.update({ where: { id: f.owner.id }, data: { role: 'STAFF' } });
    const disabled = new MembershipService(
      prisma,
      new ConfigService({ PROJECT_OPS_TENANCY_ENABLED: 'false' }),
    );
    expect(await disabled.hasManagementRole(f.owner, f.ws.id)).toBe(false);
    expect((await admin.user.findUniqueOrThrow({ where: { id: f.owner.id } })).role).toBe('STAFF');
  });

  it('owner creates a hash-only capability; verified JIT has zero memberships and explicit accept joins exactly one workspace', async () => {
    const f = await proposal();
    const stored = await admin.workspaceInvitation.findUniqueOrThrow({
      where: { id: f.invite.id },
    });
    expect(stored.tokenHash).toBe(createHash('sha256').update(f.invite.token).digest('hex'));
    expect(JSON.stringify(stored)).not.toContain(f.invite.token);
    const user = await login(f.invited);
    await membership.ensureSeededMembership(user);
    expect(await membership.listActiveMemberships(user)).toEqual([]);
    const session = await auth.generateTokenForUser(user);
    expect(jwt.decode(session.access_token).email_verified).toBe(true);
    const joined = await post(user, '/workspace-invitations/accept', { token: f.invite.token });
    expect(joined.status).toBe(201);
    expect(joined.body.workspaceId).toBe(f.ws.id);
    expect((await membership.listActiveMemberships(user)).map((x) => x.workspaceId)).toEqual([
      f.ws.id,
    ]);
    expect(
      (await post(user, '/workspace-invitations/accept', { token: f.invite.token })).status,
    ).toBe(400);
  });
  it('denies unverified/mismatched/expired/revoked invitation JIT and subject rebinding', async () => {
    const f = await proposal();
    for (const flag of [false, undefined, 'true'])
      await expect(
        auth.validateKeycloakUser(randomUUID(), { email: f.invited, email_verified: flag }),
      ).rejects.toThrow();
    await expect(login(email())).rejects.toThrow();
    const user = await login(f.invited);
    await expect(login(f.invited)).rejects.toThrow('different identity');
    expect(
      (await post(user, '/workspace-invitations/accept', { token: f.invite.token }, false)).status,
    ).toBe(403);
    await admin.workspaceInvitation.update({
      where: { id: f.invite.id },
      data: { status: 'revoked' },
    });
    expect(
      (await post(user, '/workspace-invitations/accept', { token: f.invite.token })).status,
    ).toBe(400);
    const g = await proposal();
    await admin.workspaceInvitation.update({
      where: { id: g.invite.id },
      data: { expiresAt: new Date(0) },
    });
    await expect(login(g.invited)).rejects.toThrow();
  });
  it('guards owner authority, foreign workspace, role and PAT routes without capability disclosure', async () => {
    const f = await proposal(),
      other = await fixture();
    expect(
      (await post(other.owner, `/workspaces/${f.ws.id}/invitations`, { email: email() })).status,
    ).toBe(403);
    expect(
      (await post(f.owner, `/workspaces/${f.ws.id}/invitations`, { email: email(), role: 'OWNER' }))
        .status,
    ).toBe(400);
    expect(
      (await post(other.owner, '/workspace-invitations/accept', { token: f.invite.token })).status,
    ).toBe(403);
    const p = await asWebSession(() => pat.create(f.owner, {
      name: 'isolated narrow PAT',
      scopes: ['read:projects'],
      expiresAt: new Date(Date.now() + 60000),
      workspaceId: f.ws.id,
    }));
    for (const [method, path, body] of [
      ['post', `/workspaces/${f.ws.id}/invitations`, { email: email() }],
      ['get', `/workspaces/${f.ws.id}/invitations`, {}],
      ['delete', `/workspaces/${f.ws.id}/invitations/${f.invite.id}`, {}],
      ['post', '/workspace-invitations/accept', { token: f.invite.token }],
    ] as const) {
      expect(
        (
          await request(app.getHttpServer())
            [method](path)
            .set('Authorization', 'Bearer ' + p.plaintext)
            .send(body)
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await request(app.getHttpServer())
          .post('/workspace-invitations/accept')
          .send({ token: f.invite.token })
      ).status,
    ).toBe(401);
    expect(
      (await admin.workspaceInvitation.findUniqueOrThrow({ where: { id: f.invite.id } })).status,
    ).toBe('pending');
  });
  it('does not bypass configured entitlements or admit federation/machine claims through pending invitations', async () => {
    const f = await proposal();
    config.set('PROJECT_OPS_ENTITLEMENTS_ENABLED', 'true');
    config.set('UC_ENTITLEMENTS_URL', 'http://127.0.0.1:1');
    try {
      await expect(login(f.invited)).rejects.toThrow();
    } finally {
      config.set('PROJECT_OPS_ENTITLEMENTS_ENABLED', 'false');
    }
    for (const patch of [
      { iss: 'https://brigade.unicorncommander.ai', aud: 'project-ops' },
      { clientId: 'project-ops' },
      { act: { client_id: 'service' } },
    ])
      await expect(
        auth.validateJwtPayload({
          iss: 'https://auth.unicorncommander.ai/realms/uchub',
          sub: randomUUID(),
          email: f.invited,
          email_verified: true,
          ...patch,
        }),
      ).rejects.toThrow();
  });
  it('classifies machines without provisioning people and denies invitation HTTP operations', async () => {
    const f = await proposal();
    const usersBefore = await admin.user.count();
    for (const claims of [
      { iss: realmIssuer, client_id: 'project-ops', email: f.invited, email_verified: true },
      { iss: realmIssuer, azp: 'project-ops', preferred_username: 'service-account-project-ops', email: f.invited, email_verified: true },
      { iss: brigadeIssuer, aud: 'project-ops', act: { client_id: 'meeting-ops' } },
    ]) {
      const payload = { sub: randomUUID(), aud: 'project-ops', workspace_id: f.ws.id, ...claims };
      const principal = await auth.validateJwtPayload(payload);
      expect(principal).toMatchObject({ __isFederationActor: true, role: null, email: null });
      const credential = signMachine(payload);
      for (const [method, path, body] of [
        ['post', `/workspaces/${f.ws.id}/invitations`, { email: email() }],
        ['get', `/workspaces/${f.ws.id}/invitations`, {}],
        ['delete', `/workspaces/${f.ws.id}/invitations/${f.invite.id}`, {}],
        ['post', '/workspace-invitations/accept', { token: f.invite.token }],
      ] as const) {
        expect((await request(app.getHttpServer())[method](path)
          .set('Authorization', 'Bearer ' + credential).send(body)).status).toBe(403);
      }
    }
    expect(await admin.user.count()).toBe(usersBefore);
    expect((await admin.workspaceInvitation.findUniqueOrThrow({ where: { id: f.invite.id } })).status).toBe('pending');
    expect(await admin.membership.count({ where: { workspaceId: f.ws.id } })).toBe(1);
  });
  it('serializes concurrent redemption, preserves member roles, and refuses suspended membership/workspace', async () => {
    const f = await proposal();
    const user = await login(f.invited);
    const responses = await Promise.all([
      post(user, '/workspace-invitations/accept', { token: f.invite.token }),
      post(user, '/workspace-invitations/accept', { token: f.invite.token }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 400]);
    const g = await proposal();
    const member = await login(g.invited);
    await admin.membership.create({
      data: {
        userKey: member.keycloakId!,
        workspaceId: g.ws.id,
        role: 'VIEWER',
        status: 'SUSPENDED',
      },
    });
    expect(
      (await post(member, '/workspace-invitations/accept', { token: g.invite.token })).status,
    ).toBe(403);
    const existing = await proposal();
    const active = await login(existing.invited);
    await admin.membership.create({
      data: {
        userKey: active.keycloakId!,
        workspaceId: existing.ws.id,
        role: 'VIEWER',
        status: 'ACTIVE',
      },
    });
    const preserved = await post(active, '/workspace-invitations/accept', {
      token: existing.invite.token,
    });
    expect(preserved.status).toBe(201);
    expect(preserved.body.role).toBe('VIEWER');
    const h = await proposal();
    const invited = await login(h.invited);
    await admin.workspace.update({ where: { id: h.ws.id }, data: { status: 'archived' } });
    expect(
      (await post(invited, '/workspace-invitations/accept', { token: h.invite.token })).status,
    ).toBe(403);
    expect(await membership.listActiveMemberships(invited)).toEqual([]);
  });
  it('rejects machine session markers and preserves a single identity binding under concurrency', async () => {
    const f = await proposal();
    for (const patch of [
      { act: { client_id: 'service' } },
      { clientId: 'service' },
      { client_id: 'service' },
      { preferred_username: 'service-account-fixture' },
    ]) {
      const credential = jwt.sign({
        sub: f.owner.id,
        email: f.owner.email,
        email_verified: true,
        ...patch,
      });
      expect(
        (
          await request(app.getHttpServer())
            .get(`/workspaces/${f.ws.id}/invitations`)
            .set('Authorization', 'Bearer ' + credential)
        ).status,
      ).toBe(403);
    }
    const mixed = await fixture();
    await admin.user.update({
      where: { id: mixed.owner.id },
      data: { email: mixed.owner.email.toUpperCase() },
    });
    await expect(
      auth.validateKeycloakUser(randomUUID(), {
        email: mixed.owner.email.toLowerCase(),
        email_verified: true,
      }),
    ).rejects.toThrow('different identity');
    const e = email();
    const unbound = await admin.user.create({
      data: { email: e, username: e, firstName: 'Unbound', lastName: 'Fixture', role: 'STAFF' },
    });
    const subjects = [randomUUID(), randomUUID()];
    const results = await Promise.allSettled(
      subjects.map((sub) => auth.validateKeycloakUser(sub, { email: e, email_verified: true })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results.findIndex((r) => r.status === 'fulfilled');
    expect((await admin.user.findUniqueOrThrow({ where: { id: unbound.id } })).keycloakId).toBe(
      subjects[winner],
    );
    const user = await login(f.invited);
    expect(
      (
        await request(app.getHttpServer())
          .get('/auth/profile')
          .set('Authorization', 'Bearer ' + token(user))
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app.getHttpServer())
          .get(`/workspaces/${f.ws.id}/invitations`)
          .set('Authorization', 'Bearer ' + token(user))
      ).status,
    ).toBe(403);
  });
  it('waits for membership revocation and rechecks expiry after a workspace lock wait', async () => {
    const f = await proposal();
    const user = await login(f.invited);
    await admin.membership.create({
      data: { userKey: user.keycloakId!, workspaceId: f.ws.id, role: 'VIEWER', status: 'ACTIVE' },
    });
    let started!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => (started = resolve));
    const unlock = new Promise<void>((resolve) => (release = resolve));
    const blocker = admin.$transaction(async (tx) => {
      await tx.membership.update({
        where: { userKey_workspaceId: { userKey: user.keycloakId!, workspaceId: f.ws.id } },
        data: { status: 'SUSPENDED' },
      });
      started();
      await unlock;
    });
    await locked;
    const redemption = post(user, '/workspace-invitations/accept', { token: f.invite.token }).then(
      (r) => r,
    );
    await new Promise((r) => setTimeout(r, 150));
    release();
    await blocker;
    expect((await redemption).status).toBe(403);
    expect(
      (await admin.workspaceInvitation.findUniqueOrThrow({ where: { id: f.invite.id } })).status,
    ).toBe('pending');
    const g = await proposal();
    const other = await login(g.invited);
    await admin.workspaceInvitation.update({
      where: { id: g.invite.id },
      data: { expiresAt: new Date(Date.now() + 500) },
    });
    let locked2!: () => void;
    let release2!: () => void;
    const ready2 = new Promise<void>((resolve) => (locked2 = resolve));
    const unlock2 = new Promise<void>((resolve) => (release2 = resolve));
    const blocker2 = admin.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id=${g.ws.id} FOR UPDATE`;
      locked2();
      await unlock2;
    });
    await ready2;
    const expired = post(other, '/workspace-invitations/accept', { token: g.invite.token }).then(
      (r) => r,
    );
    await new Promise((r) => setTimeout(r, 700));
    release2();
    await blocker2;
    expect((await expired).status).toBe(400);
    expect(await membership.listActiveMemberships(other)).toEqual([]);
  });
  it('rolls membership back if token consumption fails; revoke is exact-workspace and removes admission', async () => {
    const f = await proposal();
    const user = await login(f.invited);
    await admin.$executeRawUnsafe(
      `CREATE FUNCTION invite_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${f.invite.id}' AND NEW.status='accepted' THEN RAISE EXCEPTION 'isolated failure'; END IF; RETURN NEW; END $$`,
    );
    await admin.$executeRawUnsafe(
      'CREATE TRIGGER invite_test_failure BEFORE UPDATE ON workspace_invitations FOR EACH ROW EXECUTE FUNCTION invite_test_failure()',
    );
    try {
      expect(
        (await post(user, '/workspace-invitations/accept', { token: f.invite.token })).status,
      ).toBe(500);
      expect(await membership.listActiveMemberships(user)).toEqual([]);
      expect(
        (await admin.workspaceInvitation.findUniqueOrThrow({ where: { id: f.invite.id } })).status,
      ).toBe('pending');
    } finally {
      await admin.$executeRawUnsafe('DROP TRIGGER invite_test_failure ON workspace_invitations');
      await admin.$executeRawUnsafe('DROP FUNCTION invite_test_failure()');
    }
    const g = await proposal();
    const response = await request(app.getHttpServer())
      .delete(`/workspaces/${g.ws.id}/invitations/${g.invite.id}`)
      .set('Authorization', 'Bearer ' + token(g.owner));
    expect(response.status).toBe(200);
    await expect(login(g.invited)).rejects.toThrow();
  });
  it('VIEWER session and overscoped PAT cannot write REST projects/tasks/time; MEMBER writes still work', async () => {
    const f = await fixture();
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { role: 'VIEWER' },
    });
    const mint = await post(f.owner, '/auth/pats', {
      name: 'Viewer personal token',
      scopes: ['read:projects'],
      workspaceId: f.ws.id,
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    });
    expect(mint.status).toBe(201);
    expect(
      (
        await post(f.owner, '/client-portal/projects/unknown/comments', {
          content: 'Denied staff viewer',
        })
      ).status,
    ).toBe(403);
    const p = await asWebSession(() => pat.create(f.owner, {
      name: 'isolated overscoped fixture',
      scopes: ['read:projects', 'write:projects', 'write:tasks', 'write:time'],
      workspaceId: f.ws.id,
      expiresAt: new Date(Date.now() + 60000),
    }));
    for (const credential of [token(f.owner), p.plaintext])
      for (const path of ['/projects', '/tasks', '/time-entries', '/time-entries/timer/start']) {
        expect(
          (
            await request(app.getHttpServer())
              .post(path)
              .set('Authorization', 'Bearer ' + credential)
              .send({ title: 'Denied', clientName: 'Fixture' })
          ).status,
        ).toBe(403);
      }
    expect(await admin.project.count({ where: { workspaceId: f.ws.id } })).toBe(0);
    expect(
      (
        await request(app.getHttpServer())
          .get('/projects')
          .set('Authorization', 'Bearer ' + token(f.owner))
      ).status,
    ).toBe(200);
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { role: 'MEMBER' },
    });
    expect(
      (await post(f.owner, '/projects', { title: 'Member project', clientName: 'Fixture' })).status,
    ).toBe(201);
    const ingest = await request(app.getHttpServer())
      .post('/triage/ingest')
      .set('Authorization', 'Bearer ' + token(f.owner))
      .set('X-Workspace-Id', f.ws.id)
      .send({ items: [] });
    // L2 makes this route machine-only: membership never grants federation.
    expect(ingest.status).toBe(403);
    expect(ingest.body.code).toBe('FEDERATION_ACTOR_REQUIRED');
    expect(await admin.project.count({ where: { workspaceId: f.ws.id } })).toBe(1);
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { role: 'VIEWER' },
    });
    expect(
      (await post(f.owner, '/projects', { title: 'Denied after demotion', clientName: 'Fixture' }))
        .status,
    ).toBe(403);
  });
  it('real MCP POST permits reads but denies session and overscoped PAT writes; role revocation is fresh', async () => {
    const f = await fixture();
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { role: 'VIEWER' },
    });
    const p = await asWebSession(() => pat.create(f.owner, {
      name: 'isolated MCP fixture',
      scopes: ['read:projects', 'write:projects'],
      workspaceId: f.ws.id,
      expiresAt: new Date(Date.now() + 60000),
    }));
    async function rpc(credential: string, name: string, args = {}) {
      const r = await request(app.getHttpServer())
        .post('/mcp')
        .set('Authorization', 'Bearer ' + credential)
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      expect(r.status).toBe(200);
      const row = r.text.split('\n').find((x) => x.startsWith('data: '));
      return row ? JSON.parse(row.slice(6)).result : r.body.result;
    }
    for (const credential of [token(f.owner), p.plaintext]) {
      expect((await rpc(credential, 'list_my_projects')).isError).not.toBe(true);
      const denied = await rpc(credential, 'create_project', {
        title: 'Denied MCP',
        clientName: 'Fixture',
      });
      expect(denied.isError).toBe(true);
      expect(JSON.parse(denied.content[0].text).error).toBe('workspace_write_denied');
    }
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { role: 'MEMBER' },
    });
    expect(
      (
        await rpc(token(f.owner), 'create_project', {
          title: 'Member MCP project',
          clientName: 'Fixture',
        })
      ).isError,
    ).not.toBe(true);
    expect(await admin.project.count({ where: { workspaceId: f.ws.id } })).toBe(1);
    await admin.membership.update({
      where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
      data: { status: 'SUSPENDED' },
    });
    expect(
      (
        await request(app.getHttpServer())
          .post('/mcp')
          .set('Authorization', 'Bearer ' + p.plaintext)
          .send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      ).status,
    ).toBe(403);
  });
  it('federation on-behalf-of read (092b2902): scoped to the named member, never the service identity', async () => {
    const f = await fixture();
    const other = await fixture();
    const outsider = await fixture();
    const customerId = randomUUID();
    // The federation principal's own membership, exactly as dogfood seeds it.
    for (const ws of [f.ws.id, other.ws.id]) {
      await admin.membership.create({
        data: { userKey: 'federation:customer-ops', workspaceId: ws, role: 'MEMBER', status: 'ACTIVE' },
      });
    }
    await admin.project.createMany({
      data: [
        // visible to f.owner (STAFF, creator)
        { title: 'Mine', clientName: 'Synthetic', projectNumber: randomUUID(), workspaceId: f.ws.id, createdById: f.owner.id, customerOpsCustomerId: customerId },
        // same workspace, same customer, not f.owner's: STAFF visibility hides it
        { title: 'Theirs', clientName: 'Synthetic', projectNumber: randomUUID(), workspaceId: f.ws.id, createdById: outsider.owner.id, customerOpsCustomerId: customerId },
        // f.owner's own project in ANOTHER workspace: the token workspace hides it
        { title: 'Elsewhere', clientName: 'Synthetic', projectNumber: randomUUID(), workspaceId: other.ws.id, createdById: f.owner.id, customerOpsCustomerId: customerId },
      ],
    });
    await admin.membership.create({
      data: { userKey: f.owner.keycloakId!, workspaceId: other.ws.id, role: 'MEMBER', status: 'ACTIVE' },
    });
    const base = {
      sub: 'service-account-customer-ops', workspace_id: f.ws.id, iss: brigadeIssuer,
      aud: 'project-ops', act: { client_id: 'customer-ops' }, scopes: ['projects:read'],
    };
    async function call(claims: Record<string, unknown>, ucUid: string | null, name: string, args: any, ws: string | null = f.ws.id) {
      let r = request(app.getHttpServer())
        .post('/mcp')
        .set('Authorization', 'Bearer ' + signMachine(claims))
        .set('Accept', 'application/json, text/event-stream');
      if (ws) r = r.set('X-Workspace-Id', ws);
      if (ucUid) r = r.set('X-Uc-Uid', ucUid);
      const res = await r.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      const row = res.text.split('\n').find((x) => x.startsWith('data: '));
      return { status: res.status, result: row ? JSON.parse(row.slice(6)).result : res.body.result, body: res.body };
    }
    const titles = (r: any) =>
      (r.result.structuredContent ?? JSON.parse(r.result.content[0].text)).projects.map((p: any) => p.title).sort();
    try {
      config.set('PROJECT_OPS_FEDERATION_ACTORS', 'meeting-ops,customer-ops');
      // No acting user: the service identity alone still sees nothing (no widening).
      const bare = await call(base, null, 'search_projects', { customerOpsCustomerId: customerId });
      expect(bare.status).toBe(200);
      expect(titles(bare)).toEqual([]);
      // On behalf of f.owner: exactly what f.owner may see in the token workspace.
      const mine = await call(base, f.owner.keycloakId!, 'search_projects', { customerOpsCustomerId: customerId });
      expect(mine.status).toBe(200);
      expect(titles(mine)).toEqual(['Mine']);
      // Read-only: a write tool is scope-denied and writes nothing.
      const write = await call(base, f.owner.keycloakId!, 'create_project', { title: 'Nope', clientName: 'X' });
      expect(write.result.isError).toBe(true);
      expect(await admin.project.count({ where: { workspaceId: f.ws.id, title: 'Nope' } })).toBe(0);
      // Refusals: non-member, unknown user, missing scope, other actor, other workspace.
      const refused = [
        await call(base, outsider.owner.keycloakId!, 'search_projects', { customerOpsCustomerId: customerId }),
        await call(base, randomUUID(), 'search_projects', { customerOpsCustomerId: customerId }),
        await call({ ...base, scopes: ['contacts:read'] }, f.owner.keycloakId!, 'search_projects', { customerOpsCustomerId: customerId }),
        await call({ ...base, act: { client_id: 'meeting-ops' } }, f.owner.keycloakId!, 'search_projects', { customerOpsCustomerId: customerId }),
        await call(base, f.owner.keycloakId!, 'search_projects', { customerOpsCustomerId: customerId }, other.ws.id),
      ];
      for (const r of refused) expect(r.status).toBe(403);
      // A suspended membership is honoured fresh.
      await admin.membership.update({
        where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
        data: { status: 'SUSPENDED' },
      });
      expect((await call(base, f.owner.keycloakId!, 'search_projects', { customerOpsCustomerId: customerId })).status).toBe(403);
      // Actor off the allow-list: refused even with a valid member.
      await admin.membership.update({
        where: { userKey_workspaceId: { userKey: f.owner.keycloakId!, workspaceId: f.ws.id } },
        data: { status: 'ACTIVE' },
      });
      config.set('PROJECT_OPS_FEDERATION_ACTORS', 'meeting-ops');
      expect((await call(base, f.owner.keycloakId!, 'search_projects', { customerOpsCustomerId: customerId })).status).toBe(403);
    } finally {
      config.set('PROJECT_OPS_FEDERATION_ACTORS', '');
      await admin.membership.deleteMany({ where: { userKey: 'federation:customer-ops', workspaceId: { in: [f.ws.id, other.ws.id] } } });
    }
  });
  it('actual triage guard order preserves only an allow-listed federation principal', async () => {
    const f = await fixture();
    const payload = {
      sub: 'isolated-federation-order', workspace_id: f.ws.id,
      iss: brigadeIssuer, aud: 'project-ops', act: { client_id: 'meeting-ops' },
    };
    const credential = signMachine(payload);
    try {
      config.set('PROJECT_OPS_FEDERATION_ACTORS', 'meeting-ops');
      expect(
        (
          await request(app.getHttpServer())
            .post('/triage/ingest')
            .set('Authorization', 'Bearer ' + credential)
            .send({ items: [] })
        ).status,
      ).toBe(201);
      for (const patch of [
        { act: { client_id: 'unknown-service' } },
        { workspace_id: undefined },
      ]) {
        expect((await request(app.getHttpServer()).post('/triage/ingest')
          .set('Authorization', 'Bearer ' + signMachine({ ...payload, ...patch }))
          .set('X-Workspace-Id', f.ws.id).send({ items: [] })).status).toBe(403);
      }
      expect((await request(app.getHttpServer()).post('/triage/ingest')
        .set('Authorization', 'Bearer ' + signMachine({ ...payload, aud: 'another-app' }))
        .send({ items: [] })).status).toBe(401);
      config.set('PROJECT_OPS_FEDERATION_ACTORS', '');
      expect(
        (
          await request(app.getHttpServer())
            .post('/triage/ingest')
            .set('Authorization', 'Bearer ' + credential)
            .send({ items: [] })
        ).status,
      ).toBe(403);
    } finally {
      config.set('PROJECT_OPS_FEDERATION_ACTORS', '');
    }
  });
  it('timesheet decisions emit the exact tenant and affected user audience', async () => {
    const f = await fixture();
    const manager = await admin.user.update({
      where: { id: f.owner.id },
      data: { role: 'MANAGER' },
    });
    const project = await post(manager, '/projects', {
      title: 'Time audience fixture',
      clientName: 'Fixture',
    });
    expect(project.status).toBe(201);
    const captured = jest.fn();
    const service = new TimesheetService(
      prisma,
      { log: jest.fn() } as any,
      { emit: captured } as any,
      config,
      workspace,
    );
    for (const decision of ['approve', 'reject'] as const) {
      const entry = await admin.timeEntry.create({
        data: {
          workspaceId: f.ws.id,
          userId: manager.id,
          projectId: project.body.id,
          startedAt: new Date('2026-09-01T10:00:00Z'),
          endedAt: new Date('2026-09-01T10:01:00Z'),
          durationSeconds: 60,
          approvalStatus: 'SUBMITTED',
        },
      });
      if (decision === 'approve')
        await service.approve(f.ws.id, manager, { timeEntryIds: [entry.id] });
      else
        await service.reject(f.ws.id, manager, {
          timeEntryIds: [entry.id],
          reason: 'Synthetic fixture',
        });
      expect(captured).toHaveBeenCalledWith(
        'timesheet.' + (decision === 'approve' ? 'approved' : 'rejected'),
        expect.objectContaining({ workspaceId: f.ws.id, userIds: [manager.id], count: 1 }),
      );
    }
  });
  it('real sockets enforce project/CLIENT access, deny VIEWER updates and stop revoked recipients', async () => {
    const f = await fixture(),
      foreign = await fixture();
    const createdProject = await post(f.owner, '/projects', {
      title: 'Socket fixture',
      clientName: 'Fixture',
    });
    expect(createdProject.status).toBe(201);
    const pid = createdProject.body.id;
    const peerEmail = email();
    const peer = await admin.user.create({
      data: {
        email: peerEmail,
        username: peerEmail,
        firstName: 'Peer',
        lastName: 'Fixture',
        keycloakId: randomUUID(),
        role: 'STAFF',
      },
    });
    await admin.membership.create({
      data: { userKey: peer.keycloakId!, workspaceId: f.ws.id, role: 'VIEWER' },
    });
    // A second member who is NOT on the project. Being in the workspace is not
    // enough for a plain MEMBER to open a project (PO ed38db55). A VIEWER would
    // be let in: a workspace VIEWER reads every project (decision A).
    const bystanderEmail = email();
    const bystander = await admin.user.create({
      data: {
        email: bystanderEmail,
        username: bystanderEmail,
        firstName: 'Bystander',
        lastName: 'Fixture',
        keycloakId: randomUUID(),
        role: 'STAFF',
      },
    });
    await admin.membership.create({
      data: { userKey: bystander.keycloakId!, workspaceId: f.ws.id, role: 'MEMBER' },
    });
    // The viewer under test is put on the project, so what follows still
    // proves the same thing it always did: a VIEWER can watch, not write.
    await admin.project.update({ where: { id: pid }, data: { assignedToId: peer.id } });
    await app.listen(0, '127.0.0.1');
    const port = (app.getHttpServer().address() as any).port;
    const sockets: ClientSocket[] = [];
    async function connect(user: User, workspaceId: string, issuedSession = false) {
      const credential = issuedSession
        ? (await auth.generateTokenForUser(user)).access_token
        : token(user);
      const sock = io(`http://127.0.0.1:${port}/realtime`, {
        auth: { token: credential, workspaceId },
        transports: ['websocket'],
        reconnection: false,
      });
      sockets.push(sock);
      await new Promise<void>((resolve, reject) => {
        sock.once('connected', () => resolve());
        sock.once('connect_error', reject);
        setTimeout(() => reject(new Error('Socket fixture auth timeout')), 3000).unref();
      });
      return sock;
    }
    async function send(sock: ClientSocket, event: string, data: any, success: string) {
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Socket response timeout: ' + event)),
          2000,
        );
        const ok = () => {
          clearTimeout(timer);
          sock.off('error', error);
          resolve(success);
        };
        const error = () => {
          clearTimeout(timer);
          sock.off(success, ok);
          resolve('error');
        };
        sock.once(success, ok);
        sock.once('error', error);
        sock.emit(event, data);
      });
    }
    const gateway = app.get(RealtimeGateway);
    try {
      const writer = await connect(f.owner, f.ws.id, true),
        viewer = await connect(peer, f.ws.id),
        outsider = await connect(foreign.owner, foreign.ws.id);
      const events: any[] = [];
      viewer.on('project-updated', (v) => events.push(v));
      const outside: any[] = [];
      outsider.on('project-updated', (v) => outside.push(v));
      expect(await send(viewer, 'join-project', { projectId: pid }, 'joined-project')).toBe(
        'joined-project',
      );
      expect(await send(outsider, 'join-project', { projectId: pid }, 'joined-project')).toBe(
        'error',
      );
      const unassigned = await connect(bystander, f.ws.id);
      expect(await send(unassigned, 'join-project', { projectId: pid }, 'joined-project')).toBe(
        'error',
      );
      expect(
        await send(
          viewer,
          'project-update',
          { projectId: pid, title: 'Forbidden' },
          'project-update-accepted',
        ),
      ).toBe('error');
      expect(
        await send(
          writer,
          'project-update',
          { projectId: pid, title: 'Allowed hint' },
          'project-update-accepted',
        ),
      ).toBe('project-update-accepted');
      await new Promise((r) => setTimeout(r, 50));
      expect(events).toEqual([{ projectId: pid }]);
      expect(outside).toHaveLength(0);
      await admin.membership.update({
        where: { userKey_workspaceId: { userKey: peer.keycloakId!, workspaceId: f.ws.id } },
        data: { status: 'SUSPENDED' },
      });
      await gateway.broadcastToProject(pid, 'project-updated', {
        projectId: pid,
        title: 'After revoke',
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(events).toHaveLength(1);
      expect(await send(viewer, 'join-project', { projectId: pid }, 'joined-project')).toBe(
        'error',
      );
      // A CLIENT in the same workspace still cannot subscribe to an unassigned project.
      await admin.membership.update({
        where: { userKey_workspaceId: { userKey: peer.keycloakId!, workspaceId: f.ws.id } },
        data: { status: 'ACTIVE' },
      });
      await admin.user.update({ where: { id: peer.id }, data: { role: 'CLIENT' } });
      expect(await send(viewer, 'join-project', { projectId: pid }, 'joined-project')).toBe(
        'error',
      );
      const contact = await admin.contact.create({
        data: {
          workspaceId: f.ws.id,
          userId: peer.id,
          createdById: f.owner.id,
          firstName: 'Portal',
          lastName: 'Fixture',
          email: peer.email,
        },
      });
      await admin.project.update({ where: { id: pid }, data: { contactId: contact.id } });
      // A linked contact is still fenced out until portal access is enabled
      // (portalAccessEnabled defaults to false since the 0dd649d boundary).
      expect(await send(viewer, 'join-project', { projectId: pid }, 'joined-project')).toBe(
        'error',
      );
      await admin.contact.update({
        where: { id: contact.id },
        data: { portalAccessEnabled: true },
      });
      expect(await send(viewer, 'join-project', { projectId: pid }, 'joined-project')).toBe(
        'joined-project',
      );
      await admin.membership.update({
        where: { userKey_workspaceId: { userKey: peer.keycloakId!, workspaceId: f.ws.id } },
        data: { role: 'MEMBER' },
      });
      expect(
        await send(
          viewer,
          'project-update',
          { projectId: pid, title: 'Client forged' },
          'project-update-accepted',
        ),
      ).toBe('error');
      const portalComment = await post(peer, `/client-portal/projects/${pid}/comments`, {
        content: 'Allowed portal fixture',
      });
      expect(portalComment.status).toBe(201);
      const comments: any[] = [];
      viewer.on('comment-created', (v) => comments.push(v));
      await gateway.handleCommentCreated({
        projectId: pid,
        comment: { id: 'internal', isInternal: true, content: 'Not for portal' },
      });
      await gateway.handleCommentCreated({
        projectId: pid,
        comment: {
          id: 'public',
          isInternal: false,
          content: 'Portal content',
          author: {
            id: peer.id,
            email: peer.email,
            username: peer.username,
            password: 'must-not-leak',
            keycloakId: peer.keycloakId,
          },
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(comments.map((x) => x.id)).toEqual(['public']);
      expect(comments[0].author.password).toBeUndefined();
      expect(comments[0].author.keycloakId).toBeUndefined();
      // Timesheet metadata reaches only the target user/authorized approvers, never another tenant.
      const ownerEvents: any[] = [];
      const foreignEvents: any[] = [];
      writer.on('timesheet-approved', (v) => ownerEvents.push(v));
      outsider.on('timesheet-approved', (v) => foreignEvents.push(v));
      await gateway.handleTimesheetApproved({
        workspaceId: f.ws.id,
        userIds: [f.owner.id],
        count: 1,
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(ownerEvents).toHaveLength(1);
      expect(foreignEvents).toHaveLength(0);
      await expect(gateway.broadcastToAll('unsafe', { private: true })).rejects.toThrow();
    } finally {
      sockets.forEach((s) => s.disconnect());
      await new Promise<void>((resolve) => app.getHttpServer().close(() => resolve()));
    }
  }, 15000);
  // ───────────────────────────────────────────────────────────────────────
  // POREM-N1: real row locks, two real connections (the app role and the
  // superuser pool). Nothing below is a mock: the services, the statements,
  // the lock waits and the clock are the real ones.
  // ───────────────────────────────────────────────────────────────────────
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /**
   * Resolves once PostgreSQL reports `n` sessions of this database waiting on
   * a lock or, when `orOnce` is given, as soon as that work has settled
   * (it finished instead of queueing). Never keeps polling after it returns.
   */
  async function lockWaiters(n: number, orOnce?: Promise<unknown>) {
    let over = false;
    const stop = () => (over = true);
    void orOnce?.then(stop, stop);
    for (let i = 0; i < 500 && !over; i++) {
      const rows = await admin.$queryRaw<
        Array<{ waiting: number }>
      >`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (rows[0].waiting >= n) return;
      await pause(10);
    }
    if (!over) throw new Error(`expected ${n} session(s) waiting on a lock`);
  }
  /** Take a lock from the SECOND connection and keep it until the returned function is called. */
  async function holdLock(lock: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let held!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => (held = resolve));
    const unlock = new Promise<void>((resolve) => (release = resolve));
    const holder = admin.$transaction(
      async (tx) => {
        await lock(tx);
        held();
        await unlock;
      },
      { timeout: 20000 },
    );
    await locked;
    return async () => {
      release();
      await holder;
    };
  }
  const settled = (work: Promise<unknown>) =>
    work.then(
      () => 'done' as const,
      (error) => error as Error,
    );
  const membershipRow = (userKey: string, workspaceId: string) =>
    admin.membership.findUniqueOrThrow({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
  const person = (address: string, keycloakId: string) =>
    admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Removed',
        lastName: 'Fixture',
        keycloakId,
        role: UserRole.STAFF,
      },
    });
  const provisioningService = () => new ProvisioningService(prisma, { log: jest.fn() } as any);
  const workspacesService = () =>
    new WorkspacesService(prisma, config, membership, {} as any, { log: jest.fn() } as any);

  // PO-REMOVE-T1: make "a later seed cannot re-seat a removed person" real.
  // ensureSeededMembership only seats when BOTH (a) the email is on the
  // PROJECT_OPS_ACCESS_LIST allow-list and (b) the bootstrap workspace
  // (DEFAULT_WORKSPACE_ID) exists locally. Neither held before: the seed
  // targeted the fallback bootstrap uuid and the allow-list was empty, so it
  // seated nobody whether or not a tombstone existed (membership.service.ts
  // :393-410, access-list.ts:26,61). A seed service pointed at the fixture
  // workspace plus an allow-list for the person makes the tombstone the ONLY
  // thing that can stop the seat, so the assertion is no longer vacuous.
  const previousAccessList = process.env.PROJECT_OPS_ACCESS_LIST;
  const seedService = (workspaceId: string) =>
    new MembershipService(
      prisma,
      new ConfigService({
        DEFAULT_WORKSPACE_ID: workspaceId,
        PROJECT_OPS_TENANCY_ENABLED: 'true',
      }),
    );
  const allowList = (...addresses: string[]) => {
    process.env.PROJECT_OPS_ACCESS_LIST = addresses.map((a) => `${a}:STAFF`).join(',');
    __resetAccessListCacheForTests();
  };
  afterEach(() => {
    if (previousAccessList === undefined) delete process.env.PROJECT_OPS_ACCESS_LIST;
    else process.env.PROJECT_OPS_ACCESS_LIST = previousAccessList;
    __resetAccessListCacheForTests();
  });

  it.each([
    [
      'provisioning DELETE',
      (f: { owner: User; ws: { id: string } }, subject: string) =>
        provisioningService().removeMember(f.ws.id, subject),
    ],
    [
      'owner removes the member',
      (f: { owner: User; ws: { id: string } }, subject: string) =>
        asWebSession(() => workspacesService().removeMember(f.owner, f.ws.id, subject)),
    ],
  ])(
    'POREM-N1 (%s): a removal that waited on the membership row lock is stamped AFTER the wait, so an invitation issued during the wait cannot bring the person back',
    async (_route, remove) => {
      const f = await fixture();
      await admin.workspace.update({ where: { id: f.ws.id }, data: { orgId: randomUUID() } });
      // Seated by Ops-Center, never signed in: a membership keyed by the IdP
      // subject and NO User row, so the removal cannot revoke an invitation by
      // email. The revokedAt fence is the only thing that protects this row.
      const subject = randomUUID();
      const address = email();
      await admin.membership.create({
        data: { userKey: subject, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
      });
      // The holder only LOCKS the row (the FOR SHARE that invitation create()
      // takes on an inviter's own row); it never modifies it.
      const release = await holdLock(
        (tx) =>
          tx.$queryRaw`SELECT "userKey" FROM memberships WHERE "userKey"=${subject} AND "workspaceId"=${f.ws.id} FOR SHARE`,
      );
      const removal = settled(remove(f, subject));
      let issuing!: Promise<request.Response>;
      try {
        await lockWaiters(1);
        await pause(40);
        issuing = post(f.owner, `/workspaces/${f.ws.id}/invitations`, {
          email: address,
          role: 'ADMIN',
        }).then((r) => r);
        // The owner route holds the owner rows, so create() queues behind the
        // removal (its createdAt is still its own start, inside the wait); the
        // provisioning route lets it commit at once.
        await lockWaiters(2, issuing);
        await pause(40);
      } finally {
        await release();
      }
      const outcome = await removal;
      const issued = await issuing;
      expect(outcome).toBe('done');
      expect(issued.status).toBe(201);
      const row = await membershipRow(subject, f.ws.id);
      const stored = await admin.workspaceInvitation.findUniqueOrThrow({
        where: { id: issued.body.id },
      });
      expect(row.status).toBe('REVOKED');
      expect(stored.status).toBe('pending');
      // The fence itself: the removal finished after this invitation was
      // issued, so its stamp has to be the later of the two.
      expect(row.revokedAt!.getTime()).toBeGreaterThan(stored.createdAt.getTime());
      // End to end. The subject's first sign-in is refused at the invitation gate,
      await expect(
        auth.validateKeycloakUser(subject, { email: address, email_verified: true }),
      ).rejects.toThrow();
      // and with an account from another door the accept is refused, the row
      // stays REVOKED and the stale invitation is committed as revoked.
      const removed = await person(address, subject);
      expect(
        (await post(removed, '/workspace-invitations/accept', { token: issued.body.token })).status,
      ).toBe(403);
      expect((await membershipRow(subject, f.ws.id)).status).toBe('REVOKED');
      expect(
        (await admin.workspaceInvitation.findUniqueOrThrow({ where: { id: issued.body.id } }))
          .status,
      ).toBe('revoked');
    },
  );

  it('POREM-N1 (user delete): the tombstone left by a user delete is stamped after the lock wait as well', async () => {
    const f = await fixture();
    const target = await person(email(), randomUUID());
    const subject = target.keycloakId!;
    await admin.membership.create({
      data: { userKey: subject, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
    });
    const release = await holdLock(
      (tx) =>
        tx.$queryRaw`SELECT "userKey" FROM memberships WHERE "userKey"=${subject} AND "workspaceId"=${f.ws.id} FOR SHARE`,
    );
    const removal = settled(
      asWebSession(() => new UsersService(prisma).removeInWorkspace(f.ws.id, target.id)),
    );
    // An invitation to ANOTHER address of the same person: the delete's
    // revoke-by-email cannot reach it, only the fence can.
    const other = email();
    let issuing!: Promise<request.Response>;
    try {
      await lockWaiters(1);
      await pause(40);
      issuing = post(f.owner, `/workspaces/${f.ws.id}/invitations`, {
        email: other,
        role: 'ADMIN',
      }).then((r) => r);
      // create() queues behind the delete (which holds the owner rows); its
      // createdAt is its own start, inside the wait.
      await lockWaiters(2);
      await pause(40);
    } finally {
      await release();
    }
    const outcome = await removal;
    const issued = await issuing;
    expect(outcome).toBe('done');
    expect(issued.status).toBe(201);
    const row = await membershipRow(subject, f.ws.id);
    const stored = await admin.workspaceInvitation.findUniqueOrThrow({
      where: { id: issued.body.id },
    });
    expect(row.status).toBe('REVOKED');
    expect(row.revokedAt!.getTime()).toBeGreaterThan(stored.createdAt.getTime());
    // The same subject coming back under the other address is refused.
    await expect(
      auth.validateKeycloakUser(subject, { email: other, email_verified: true }),
    ).rejects.toThrow();
    expect(await admin.user.count({ where: { keycloakId: subject } })).toBe(0);
    expect((await membershipRow(subject, f.ws.id)).status).toBe('REVOKED');
  });

  it.each([
    [
      'provisioning DELETE',
      true,
      (f: { owner: User; ws: { id: string } }, who: User) =>
        provisioningService().removeMember(f.ws.id, who.keycloakId!),
    ],
    [
      'provisioning DELETE, no membership row yet',
      false,
      (f: { owner: User; ws: { id: string } }, who: User) =>
        provisioningService().removeMember(f.ws.id, who.keycloakId!),
    ],
    [
      'owner removes the member',
      true,
      (f: { owner: User; ws: { id: string } }, who: User) =>
        asWebSession(() => workspacesService().removeMember(f.owner, f.ws.id, who.keycloakId!)),
    ],
    [
      'user delete',
      true,
      (f: { owner: User; ws: { id: string } }, who: User) =>
        asWebSession(() => new UsersService(prisma).removeInWorkspace(f.ws.id, who.id)),
    ],
  ])(
    'POREM-N1 lock order (%s): an accept forced to overlap the removal of the same person ends REVOKED with no deadlock and no 500',
    async (_route, seated, remove) => {
      const f = await fixture();
      await admin.workspace.update({ where: { id: f.ws.id }, data: { orgId: randomUUID() } });
      const address = email();
      // Invited first, then (when `seated`) given a seat through another door:
      // a live member who still holds a pending invitation to the workspace.
      const issued = await post(f.owner, `/workspaces/${f.ws.id}/invitations`, {
        email: address,
        role: 'ADMIN',
      });
      expect(issued.status).toBe(201);
      const who = await person(address, randomUUID());
      if (seated)
        await admin.membership.create({
          data: {
            userKey: who.keycloakId!,
            workspaceId: f.ws.id,
            role: 'MEMBER',
            status: 'ACTIVE',
          },
        });
      // Force the overlap. The accept is stopped at the workspace row (its
      // FOR SHARE waits on this lock; a foreign-key check does not), then the
      // removal runs into whatever the accept already holds.
      const release = await holdLock(
        (tx) => tx.$queryRaw`SELECT id FROM workspaces WHERE id=${f.ws.id} FOR NO KEY UPDATE`,
      );
      const accepting = post(who, '/workspace-invitations/accept', {
        token: issued.body.token,
      }).then((r) => r);
      let removal!: Promise<'done' | Error>;
      try {
        await lockWaiters(1);
        removal = settled(remove(f, who));
        // Either the removal finishes (nothing of the accept's is in its way)
        // or it queues behind the accept: both are the overlap.
        await lockWaiters(2, removal);
      } finally {
        await release();
      }
      const outcome = await removal;
      const answer = await accepting;
      // A deadlock (40P01) surfaces as a rejected removal or a 500 accept.
      expect(outcome).toBe('done');
      expect(answer.status).toBe(400);
      const row = await membershipRow(who.keycloakId!, f.ws.id);
      expect(row.status).toBe('REVOKED');
      expect(row.revokedAt).not.toBeNull();
      expect(
        (await admin.workspaceInvitation.findUniqueOrThrow({ where: { id: issued.body.id } }))
          .status,
      ).toBe('revoked');
    },
  );

  it.each([
    ['role', 400],
    ['workspace', 400],
    ['email', 403],
  ] as const)(
    'POREM-N1 lock order: the LOCKED read of the invitation decides; one whose %s changed after the first, unlocked read is refused and nothing is written',
    async (field, refusal) => {
      // No route edits these columns; a direct write stands in for one, so the
      // re-check under the lock is pinned and not just assumed.
      const f = await proposal();
      const elsewhere = await fixture();
      const user = await login(f.invited);
      // The accept has read the invitation and is stopped at the workspace row.
      const release = await holdLock(
        (tx) => tx.$queryRaw`SELECT id FROM workspaces WHERE id=${f.ws.id} FOR NO KEY UPDATE`,
      );
      const accepting = post(user, '/workspace-invitations/accept', {
        token: f.invite.token,
      }).then((r) => r);
      try {
        await lockWaiters(1);
        await admin.workspaceInvitation.update({
          where: { id: f.invite.id },
          data:
            field === 'role'
              ? { role: 'ADMIN' }
              : field === 'workspace'
                ? { workspaceId: elsewhere.ws.id }
                : { email: email() },
        });
      } finally {
        await release();
      }
      expect((await accepting).status).toBe(refusal);
      expect(await admin.membership.count({ where: { userKey: user.keycloakId! } })).toBe(0);
      expect(
        (await admin.workspaceInvitation.findUniqueOrThrow({ where: { id: f.invite.id } })).status,
      ).toBe('pending');
    },
  );

  it('POREM-FU-B: a stale newer invitation to one workspace does not shut the person out of another workspace that invited them (real DELETE, real sign-in)', async () => {
    const stale = await fixture();
    const good = await fixture();
    await admin.workspace.update({ where: { id: stale.ws.id }, data: { orgId: randomUUID() } });
    const subject = randomUUID();
    const address = email();
    const invite = async (f: { owner: User; ws: { id: string } }) => {
      const response = await post(f.owner, `/workspaces/${f.ws.id}/invitations`, {
        email: address,
        role: 'MEMBER',
      });
      expect(response.status).toBe(201);
      return response.body;
    };
    // The good invitation is the OLDER one; the newer one is then overtaken
    // by a removal of the subject from its workspace (a real provisioning
    // DELETE of a subject with no row: it leaves the stamped tombstone).
    const kept = await invite(good);
    await pause(20);
    const overtaken = await invite(stale);
    await pause(20);
    await provisioningService().removeMember(stale.ws.id, subject);
    expect((await membershipRow(subject, stale.ws.id)).status).toBe('REVOKED');
    // First sign-in: admitted on the strength of the good invitation.
    const user = await auth.validateKeycloakUser(subject, { email: address, email_verified: true });
    expect(await membership.listActiveMemberships(user)).toEqual([]);
    // The stale invitation is still refused at accept and the tombstone stays;
    expect(
      (await post(user, '/workspace-invitations/accept', { token: overtaken.token })).status,
    ).toBe(403);
    expect((await membershipRow(subject, stale.ws.id)).status).toBe('REVOKED');
    // the good one seats them, in its own workspace only.
    expect((await post(user, '/workspace-invitations/accept', { token: kept.token })).status).toBe(
      201,
    );
    expect((await membership.listActiveMemberships(user)).map((x) => x.workspaceId)).toEqual([
      good.ws.id,
    ]);
  });

  // ───────────────────────────────────────────────────────────────────────
  // POREM-FU-A: fences whose removal no test noticed (review 2497, item A),
  // now pinned on the real database.
  // ───────────────────────────────────────────────────────────────────────
  it('POREM-FU-A (R4-2): in a session whose time zone is America/Chicago every removal path still stamps revokedAt in UTC, and the fence still orders an ADD', async () => {
    const zoned = new PrismaClient({
      datasources: {
        db: {
          url: `${appUrl}${appUrl!.includes('?') ? '&' : '?'}options=-c%20TimeZone%3DAmerica%2FChicago`,
        },
      },
    });
    try {
      // Not vacuous: this app-role connection really runs hours behind UTC.
      const zone = await zoned.$queryRaw<Array<{ TimeZone: string }>>`SHOW TimeZone`;
      expect(zone[0].TimeZone).toBe('America/Chicago');
      const provisioning = new ProvisioningService(zoned as any, { log: jest.fn() } as any);
      const offNow = (at: Date | null) => Math.abs(at!.getTime() - Date.now());
      const f = await fixture();
      await admin.workspace.update({ where: { id: f.ws.id }, data: { orgId: randomUUID() } });
      const seat = async () => {
        const subject = randomUUID();
        await admin.membership.create({
          data: { userKey: subject, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
        });
        return subject;
      };

      // Provisioning DELETE without eventAt.
      const plain = await seat();
      const decidedBefore = new Date(Date.now() - 60_000);
      await provisioning.removeMember(f.ws.id, plain);
      expect(offNow((await membershipRow(plain, f.ws.id)).revokedAt)).toBeLessThan(60_000);
      // The fence orders in that session: an ADD decided a minute BEFORE the
      // removal is stale (409, the row stays REVOKED); one decided after it
      // reinstates.
      const stale = await provisioning.addMember(f.ws.id, plain, decidedBefore).then(
        () => null,
        (error) => error,
      );
      expect(stale?.getStatus?.()).toBe(409);
      expect((await membershipRow(plain, f.ws.id)).status).toBe('REVOKED');
      await provisioning.addMember(f.ws.id, plain, new Date(Date.now() + 1_000));
      expect(await membershipRow(plain, f.ws.id)).toMatchObject({
        status: 'ACTIVE',
        role: 'OWNER',
        revokedAt: null,
      });

      // Provisioning DELETE WITH eventAt (the other statement, two casts).
      const dated = await seat();
      await provisioning.removeMember(f.ws.id, dated, new Date(Date.now() - 1_000));
      expect(offNow((await membershipRow(dated, f.ws.id)).revokedAt)).toBeLessThan(60_000);

      // Provisioning DELETE of a subject with no row: the tombstone exists,
      // lowest role, and its own createdAt is UTC too.
      const nobody = randomUUID();
      await provisioning.removeMember(f.ws.id, nobody);
      const tombstone = await membershipRow(nobody, f.ws.id);
      expect(tombstone).toMatchObject({ status: 'REVOKED', role: 'GUEST', isDefault: false });
      expect(offNow(tombstone.revokedAt)).toBeLessThan(60_000);
      expect(offNow(tombstone.createdAt)).toBeLessThan(60_000);

      // User delete.
      const target = await person(email(), randomUUID());
      await admin.membership.create({
        data: {
          userKey: target.keycloakId!,
          workspaceId: f.ws.id,
          role: 'MEMBER',
          status: 'ACTIVE',
        },
      });
      await asWebSession(() => new UsersService(zoned as any).removeInWorkspace(f.ws.id, target.id));
      const deleted = await membershipRow(target.keycloakId!, f.ws.id);
      expect(deleted.status).toBe('REVOKED');
      expect(offNow(deleted.revokedAt)).toBeLessThan(60_000);
    } finally {
      await zoned.$disconnect();
    }
  });

  it('POREM-FU-A (R4-1): a DELETE that names an earlier eventAt never pulls back a fence that is already later, with or without a row', async () => {
    const provisioning = provisioningService();
    const f = await fixture();
    await admin.workspace.update({ where: { id: f.ws.id }, data: { orgId: randomUUID() } });
    const subject = randomUUID();
    await admin.membership.create({
      data: { userKey: subject, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
    });
    const stamp = async (userKey: string) =>
      (await membershipRow(userKey, f.ws.id)).revokedAt!.getTime();
    // The furthest ahead an event may be is 5 seconds (database clock).
    const ahead = new Date(Date.now() + 4_000);
    await provisioning.removeMember(f.ws.id, subject, ahead);
    expect(await stamp(subject)).toBe(ahead.getTime());
    // A DELETE with eventAt for a subject with NO row leaves the tombstone,
    // stamped with the later of the event and the clock.
    const nobody = randomUUID();
    await provisioning.removeMember(f.ws.id, nobody, ahead);
    expect(await membershipRow(nobody, f.ws.id)).toMatchObject({
      status: 'REVOKED',
      role: 'GUEST',
      isDefault: false,
    });
    expect(await stamp(nobody)).toBe(ahead.getTime());
    // A repeat DELETE decided EARLIER (eventAt branch): the row's own stamp wins.
    await provisioning.removeMember(f.ws.id, subject, new Date(Date.now() - 60_000));
    expect(await stamp(subject)).toBe(ahead.getTime());
    // A repeat DELETE with no eventAt: the same.
    await provisioning.removeMember(f.ws.id, subject);
    expect(await stamp(subject)).toBe(ahead.getTime());
    // So an ADD decided before that fence is still stale.
    const stale = await provisioning.addMember(f.ws.id, subject, new Date()).then(
      () => null,
      (error) => error,
    );
    expect(stale?.getStatus?.()).toBe(409);
    expect((await membershipRow(subject, f.ws.id)).status).toBe('REVOKED');
  });

  it('POREM-FU-A (R4-5): an operator create over a tombstone reactivates the row and clears revokedAt in the same write', async () => {
    const f = await fixture();
    const subject = randomUUID();
    await admin.membership.create({
      data: {
        userKey: subject,
        workspaceId: f.ws.id,
        role: 'MEMBER',
        status: 'REVOKED',
        revokedAt: new Date(Date.now() - 60_000),
      },
    });
    const address = email();
    await asWebSession(() => new UsersService(prisma).createAsOperator(f.ws.id, {
      email: address,
      username: address,
      firstName: 'Operator',
      lastName: 'Created',
      keycloakId: subject,
    }));
    expect(await membershipRow(subject, f.ws.id)).toMatchObject({
      status: 'ACTIVE',
      revokedAt: null,
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  // Round 2 (Codex review 2504): the identity re-key and the phase 2 seed are
  // removals/merges like any other. Real database, real locks.
  // ───────────────────────────────────────────────────────────────────────
  it('POREM-R5-2: an SSO link (identity re-key) that overlaps a removal of the row already under the NEW key never brings it back, and nothing deadlocks', async () => {
    // A local account (rows keyed by users.id) whose subject was also seated
    // by Ops-Center (rows keyed by the IdP subject) in the same two workspaces.
    const [first, second] = [await fixture(), await fixture()].sort((a, b) =>
      a.ws.id < b.ws.id ? -1 : 1,
    );
    await admin.workspace.update({ where: { id: second.ws.id }, data: { orgId: randomUUID() } });
    const address = email();
    const local = await admin.user.create({
      data: {
        email: address,
        username: address,
        firstName: 'Local',
        lastName: 'Fixture',
        role: UserRole.STAFF,
      },
    });
    const subject = randomUUID();
    for (const userKey of [local.id, subject])
      for (const f of [first, second])
        await admin.membership.create({
          data: { userKey, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
        });
    // Force the overlap: the link is stopped at the new-key row of the FIRST
    // workspace; the removal of the new-key row of the SECOND then commits.
    const release = await holdLock(
      (tx) =>
        tx.$queryRaw`SELECT "userKey" FROM memberships WHERE "userKey"=${subject} AND "workspaceId"=${first.ws.id} FOR UPDATE`,
    );
    const linking = auth
      .validateKeycloakUser(subject, { email: address, email_verified: true })
      .then(
        (user) => user,
        (error) => error as Error,
      );
    let removal!: Promise<'done' | Error>;
    try {
      await lockWaiters(1);
      removal = settled(provisioningService().removeMember(second.ws.id, subject));
      await lockWaiters(2, removal);
    } finally {
      await release();
    }
    const removed = await removal;
    const linked = await linking;
    // No 40P01, no 500: both finish.
    expect(removed).toBe('done');
    expect(linked).not.toBeInstanceOf(Error);
    expect((linked as User).keycloakId).toBe(subject);
    // The removal stands: the merged row is REVOKED and keeps its fence.
    const gone = await membershipRow(subject, second.ws.id);
    expect(gone.status).toBe('REVOKED');
    expect(gone.revokedAt).not.toBeNull();
    // The other workspace merged normally, and nothing is left under the old key.
    expect((await membershipRow(subject, first.ws.id)).status).toBe('ACTIVE');
    expect(await admin.membership.count({ where: { userKey: local.id } })).toBe(0);
  });

  const seedInvitation = (workspaceId: string, address: string, createdByKey: string) =>
    admin.workspaceInvitation.create({
      data: {
        workspaceId,
        email: address,
        role: 'MEMBER',
        tokenHash: createHash('sha256').update(randomUUID()).digest('hex'),
        createdByKey,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
  const invitationStatus = async (id: string) =>
    (await admin.workspaceInvitation.findUniqueOrThrow({ where: { id } })).status;

  it('POREM-R5-3: the phase 2 seed revoke stamps revokedAt from the DATABASE clock (the application clock is an hour behind here) and revokes the pending invitations of the workspaces it revokes', async () => {
    const keep = await fixture();
    const other = await fixture();
    const who = await person(email(), randomUUID());
    const key = who.keycloakId!;
    for (const f of [keep, other])
      await admin.membership.create({
        data: {
          userKey: key,
          workspaceId: f.ws.id,
          role: 'MEMBER',
          status: 'ACTIVE',
          isDefault: f === other,
        },
      });
    const stale = await seedInvitation(other.ws.id, who.email, other.owner.keycloakId!);
    const kept = await seedInvitation(keep.ws.id, who.email, keep.owner.keycloakId!);
    const stranger = await seedInvitation(other.ws.id, email(), other.owner.keycloakId!);
    // The seed host's clock trails the database by an hour.
    const RealDate = Date;
    class Behind extends RealDate {
      constructor(...args: any[]) {
        if (args.length) super(...(args as [any]));
        else super(RealDate.now() - 3_600_000);
      }
      static now() {
        return RealDate.now() - 3_600_000;
      }
    }
    let revoked: string[];
    (globalThis as any).Date = Behind;
    try {
      revoked = await revokeOtherMemberships(admin, key, who.email.toUpperCase(), keep.ws.id);
    } finally {
      (globalThis as any).Date = RealDate;
    }
    expect(revoked).toEqual([other.ws.id]);
    const row = await membershipRow(key, other.ws.id);
    expect(row).toMatchObject({ status: 'REVOKED', isDefault: false });
    expect(Math.abs(row.revokedAt!.getTime() - Date.now())).toBeLessThan(60_000);
    // So the fence is later than the invitation issued before it,
    expect(row.revokedAt!.getTime()).toBeGreaterThan(stale.createdAt.getTime());
    // and that invitation is revoked in the same transaction; the kept
    // workspace's invitation and another person's are not touched.
    expect(await invitationStatus(stale.id)).toBe('revoked');
    expect(await invitationStatus(kept.id)).toBe('pending');
    expect(await invitationStatus(stranger.id)).toBe('pending');
    expect((await membershipRow(key, keep.ws.id)).status).toBe('ACTIVE');
    // Idempotent: a second run revokes nothing and moves no fence.
    expect(await revokeOtherMemberships(admin, key, who.email, keep.ws.id)).toEqual([]);
    expect((await membershipRow(key, other.ws.id)).revokedAt!.getTime()).toBe(
      row.revokedAt!.getTime(),
    );
  });

  it('POREM-R5-3: the phase 2 seed revoke that waited on a row lock is stamped after the wait', async () => {
    const keep = await fixture();
    const other = await fixture();
    const who = await person(email(), randomUUID());
    const key = who.keycloakId!;
    for (const f of [keep, other])
      await admin.membership.create({
        data: { userKey: key, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
      });
    const release = await holdLock(
      (tx) =>
        tx.$queryRaw`SELECT "userKey" FROM memberships WHERE "userKey"=${key} AND "workspaceId"=${other.ws.id} FOR SHARE`,
    );
    const revoking = settled(revokeOtherMemberships(admin, key, who.email, keep.ws.id));
    let during!: Date;
    try {
      await lockWaiters(1);
      await pause(40);
      // An invitation to another address of the person, issued during the wait.
      during = (await seedInvitation(other.ws.id, email(), other.owner.keycloakId!)).createdAt;
      await pause(40);
    } finally {
      await release();
    }
    expect(await revoking).toBe('done');
    const row = await membershipRow(key, other.ws.id);
    expect(row.status).toBe('REVOKED');
    expect(row.revokedAt!.getTime()).toBeGreaterThan(during.getTime());
  });

  it('POREM-R5-4: the 5 second future bound on eventAt is measured against the DATABASE clock; moving only the application clock (a minute fast, a minute slow) changes no answer, on ADD and on DELETE', async () => {
    const provisioning = provisioningService();
    const f = await fixture();
    await admin.workspace.update({ where: { id: f.ws.id }, data: { orgId: randomUUID() } });
    const seated = randomUUID();
    await admin.membership.create({
      data: { userKey: seated, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
    });
    const RealDate = Date;
    const withAppClock = async <T>(offsetMs: number, work: () => Promise<T>): Promise<T> => {
      class Shifted extends RealDate {
        constructor(...args: any[]) {
          if (args.length) super(...(args as [any]));
          else super(RealDate.now() + offsetMs);
        }
        static now() {
          return RealDate.now() + offsetMs;
        }
      }
      (globalThis as any).Date = Shifted;
      try {
        return await work();
      } finally {
        (globalThis as any).Date = RealDate;
      }
    };
    const status = (work: Promise<unknown>) =>
      work.then(
        () => 'taken',
        (error) => error?.getStatus?.() ?? error,
      );
    for (const appClock of [0, 60_000, -60_000]) {
      // 30 s ahead of the TRUE time: refused whatever this node's clock says
      // (a node a minute fast would think it is 30 s in the past).
      const tooFar = new RealDate(RealDate.now() + 30_000);
      const nobody = randomUUID();
      expect(
        await withAppClock(appClock, () => status(provisioning.addMember(f.ws.id, nobody, tooFar))),
      ).toBe(400);
      expect(
        await withAppClock(appClock, () =>
          status(provisioning.removeMember(f.ws.id, seated, tooFar)),
        ),
      ).toBe(400);
      expect(
        await withAppClock(appClock, () =>
          status(provisioning.removeMember(f.ws.id, nobody, tooFar)),
        ),
      ).toBe(400);
      // Nothing was written: no row for the unknown subject, the member untouched.
      expect(await admin.membership.count({ where: { userKey: nobody } })).toBe(0);
      expect((await membershipRow(seated, f.ws.id)).status).toBe('ACTIVE');
      // 2 s ahead of the true time: taken whatever this node's clock says
      // (a node a minute slow would think it is 62 s ahead).
      const near = new RealDate(RealDate.now() + 2_000);
      const fresh = randomUUID();
      expect(
        await withAppClock(appClock, () => status(provisioning.addMember(f.ws.id, fresh, near))),
      ).toBe('taken');
      expect(
        await withAppClock(appClock, () => status(provisioning.removeMember(f.ws.id, fresh, near))),
      ).toBe('taken');
      expect((await membershipRow(fresh, f.ws.id)).status).toBe('REVOKED');
    }
  });

  it('POREM-R5-5: the operator runbook SQL for a person removal (run from docs/ops/customer-data-export-and-deletion.md) keeps a REVOKED tombstone stamped from the database clock and revokes the pending invitation', async () => {
    const runbook = readFileSync(
      join(process.cwd(), '..', 'docs', 'ops', 'customer-data-export-and-deletion.md'),
      'utf8',
    );
    const section = runbook.slice(runbook.indexOf('### Person deletion order'));
    const block = /```sql\n([\s\S]*?)```/.exec(section)![1];
    const f = await fixture();
    const other = await fixture();
    const who = await person(email(), randomUUID());
    // Rows under both keys the runbook names (the local id and the subject),
    // one of them the default, plus a row in a workspace it must not touch.
    await admin.membership.create({
      data: {
        userKey: who.keycloakId!,
        workspaceId: f.ws.id,
        role: 'ADMIN',
        status: 'ACTIVE',
        isDefault: true,
      },
    });
    await admin.membership.create({
      data: { userKey: who.id, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
    });
    await admin.membership.create({
      data: {
        userKey: who.keycloakId!,
        workspaceId: other.ws.id,
        role: 'MEMBER',
        status: 'ACTIVE',
      },
    });
    const pending = await seedInvitation(f.ws.id, who.email, f.owner.keycloakId!);
    const elsewhere = await seedInvitation(other.ws.id, who.email, other.owner.keycloakId!);
    const bindings = { ws: f.ws.id, user: who.id, sub: who.keycloakId!, email: who.email };
    const statements = extractRunbookStatements(block, bindings);
    expect(statements.some((s) => /^DELETE FROM "memberships"/i.test(s))).toBe(false);
    expect(statements.length).toBeGreaterThanOrEqual(3);
    // Guard (b): every statement must be an allowlisted runbook shape bound to
    // this fixture, checked before a single one runs.
    for (const statement of statements) assertRunbookStatementAllowed(statement, bindings);
    // The runbook's own BEGIN ... COMMIT, on one connection.
    await admin.$transaction(async (tx) => {
      for (const statement of statements) await tx.$executeRawUnsafe(statement);
    });
    for (const key of [who.keycloakId!, who.id]) {
      const row = await membershipRow(key, f.ws.id);
      expect(row).toMatchObject({ status: 'REVOKED', isDefault: false });
      expect(Math.abs(row.revokedAt!.getTime() - Date.now())).toBeLessThan(60_000);
      expect(row.revokedAt!.getTime()).toBeGreaterThan(pending.createdAt.getTime());
    }
    expect(await invitationStatus(pending.id)).toBe('revoked');
    // The other workspace is not this removal's business.
    expect((await membershipRow(who.keycloakId!, other.ws.id)).status).toBe('ACTIVE');
    expect(await invitationStatus(elsewhere.id)).toBe('pending');
    // The tombstone does its job, and the seed is REAL: allow-list the person
    // and point the seed's bootstrap workspace at this fixture, so the seed
    // WOULD seat them were it not for the tombstone.
    const control = await person(email(), randomUUID());
    allowList(who.email, control.email);
    const seed = seedService(f.ws.id);
    // WITH the tombstone: the allow-list seed leaves both keys REVOKED.
    await seed.ensureSeededMembership(who);
    expect((await membershipRow(who.keycloakId!, f.ws.id)).status).toBe('REVOKED');
    expect((await membershipRow(who.id, f.ws.id)).status).toBe('REVOKED');
    // WITHOUT a tombstone (a control person, same allow-list + bootstrap
    // workspace): the very same seed call SEATS them ACTIVE — proving the
    // REVOKED result above is the tombstone, not a seed that seats nobody.
    await seed.ensureSeededMembership(control);
    expect((await membershipRow(control.keycloakId!, f.ws.id)).status).toBe('ACTIVE');
  });

  it('POREM-R6-F2: the operator runbook leaves a stamped REVOKED tombstone even when NO membership row exists, so a later seed cannot seat the person', async () => {
    const runbook = readFileSync(
      join(process.cwd(), '..', 'docs', 'ops', 'customer-data-export-and-deletion.md'),
      'utf8',
    );
    const section = runbook.slice(runbook.indexOf('### Person deletion order'));
    const block = /```sql\n([\s\S]*?)```/.exec(section)![1];
    const f = await fixture();
    const who = await person(email(), randomUUID());
    // Neither of this person's keys has a row (the fixture owner's row is not
    // theirs): the runbook's UPDATE alone would revoke nothing.
    expect(
      await admin.membership.count({
        where: { workspaceId: f.ws.id, userKey: { in: [who.id, who.keycloakId!] } },
      }),
    ).toBe(0);
    const bindings = { ws: f.ws.id, user: who.id, sub: who.keycloakId!, email: who.email };
    const statements = extractRunbookStatements(block, bindings);
    for (const statement of statements) assertRunbookStatementAllowed(statement, bindings);
    await admin.$transaction(async (tx) => {
      for (const statement of statements) await tx.$executeRawUnsafe(statement);
    });
    // The runbook INSERTed a stamped REVOKED tombstone for the canonical (subject) key.
    const row = await membershipRow(who.keycloakId!, f.ws.id);
    expect(row).toMatchObject({ status: 'REVOKED', isDefault: false, role: 'GUEST' });
    expect(Math.abs(row.revokedAt!.getTime() - Date.now())).toBeLessThan(60_000);
    // The tombstone does its job, and the seed is REAL: allow-list the person
    // and point the seed's bootstrap workspace at this fixture, so the seed
    // WOULD seat them were it not for the tombstone.
    const control = await person(email(), randomUUID());
    allowList(who.email, control.email);
    const seed = seedService(f.ws.id);
    // WITH the tombstone: the allow-list seed sees the REVOKED row and leaves
    // it REVOKED — it never creates an ACTIVE membership.
    await seed.ensureSeededMembership(who);
    expect((await membershipRow(who.keycloakId!, f.ws.id)).status).toBe('REVOKED');
    expect(
      await admin.membership.count({ where: { userKey: who.keycloakId!, status: 'ACTIVE' } }),
    ).toBe(0);
    // WITHOUT a tombstone (a control person, same allow-list + bootstrap
    // workspace): the very same seed call SEATS them ACTIVE — proving the
    // REVOKED result above is the tombstone, not a seed that seats nobody.
    await seed.ensureSeededMembership(control);
    expect((await membershipRow(control.keycloakId!, f.ws.id)).status).toBe('ACTIVE');
  });

  it('POREM-R6-F1: a runbook tombstone UPDATE with no WHERE is rejected before it runs, and nothing executes', async () => {
    const f = await fixture();
    const who = await person(email(), randomUUID());
    await admin.membership.create({
      data: { userKey: who.keycloakId!, workspaceId: f.ws.id, role: 'MEMBER', status: 'ACTIVE' },
    });
    const bindings = { ws: f.ws.id, user: who.id, sub: who.keycloakId!, email: who.email };
    const before = await admin.membership.count();
    // A runbook block whose tombstone UPDATE lost its WHERE clause: it would
    // revoke every membership in the database if it ran.
    const badBlock = [
      'BEGIN;',
      'UPDATE "memberships"',
      'SET "status" = \'REVOKED\',',
      '    "isDefault" = false,',
      `    "revokedAt" = GREATEST("revokedAt", (clock_timestamp() AT TIME ZONE 'UTC'));`,
      'COMMIT;',
    ].join('\n');
    const statements = extractRunbookStatements(badBlock, bindings);
    expect(() => statements.forEach((s) => assertRunbookStatementAllowed(s, bindings))).toThrow(
      /WHERE/,
    );
    // Nothing ran: the row is still ACTIVE and the global count is unchanged.
    expect((await membershipRow(who.keycloakId!, f.ws.id)).status).toBe('ACTIVE');
    expect(await admin.membership.count()).toBe(before);
  });

  it('POREM-R5-7: a provisioning ADD that loses the race to a tombstone it could not read answers 409 (stale), not 200, and the row stays REVOKED', async () => {
    const provisioning = provisioningService();
    const f = await fixture();
    await admin.workspace.update({ where: { id: f.ws.id }, data: { orgId: randomUUID() } });
    const subject = randomUUID();
    // A removal of a subject with no row is in flight: its tombstone is
    // written but not committed, so the ADD's read finds no row.
    let written!: () => void;
    let commit!: () => void;
    const inserted = new Promise<void>((resolve) => (written = resolve));
    const go = new Promise<void>((resolve) => (commit = resolve));
    const removal = admin.$transaction(
      async (tx) => {
        await tx.$executeRaw`INSERT INTO memberships ("userKey", "workspaceId", role, status, "isDefault", "revokedAt", "createdAt")
          VALUES (${subject}, ${f.ws.id}, 'GUEST'::"WorkspaceRole", 'REVOKED'::"MembershipStatus", false,
            (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`;
        written();
        await go;
      },
      { timeout: 20000 },
    );
    await inserted;
    // Decided BEFORE that removal.
    const adding = provisioning.addMember(f.ws.id, subject, new Date(Date.now() - 60_000)).then(
      () => 'taken',
      (error) => error?.getStatus?.() ?? error,
    );
    try {
      await lockWaiters(1);
    } finally {
      commit();
      await removal;
    }
    expect(await adding).toBe(409);
    expect((await membershipRow(subject, f.ws.id)).status).toBe('REVOKED');
    // And one decided after it is taken.
    await provisioning.addMember(f.ws.id, subject, new Date());
    expect(await membershipRow(subject, f.ws.id)).toMatchObject({
      status: 'ACTIVE',
      role: 'OWNER',
    });
  });
  (process.env.INVITATION_BROWSER_URL ? it : it.skip)(
    'actual owner and invitee browser UI uses body-only capability and real guarded routes',
    async () => {
      await app.listen(55487, '127.0.0.1');
      const f = await fixture();
      const e = email();
      const invitee = await admin.user.create({
        data: {
          email: e,
          username: e,
          firstName: 'Invited',
          lastName: 'Fixture',
          keycloakId: randomUUID(),
          role: 'STAFF',
        },
      });
      try {
        const result = await new Promise<number>((resolve, reject) => {
          const child = spawn('python3', ['tests/integration/invitations/browser-proof.py'], {
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let output = '';
          child.stdout.on('data', (d) => (output += d));
          child.stderr.on('data', (d) => (output += d));
          child.on('error', reject);
          child.on('exit', (code) => {
            if (code !== 0) reject(new Error(output));
            else resolve(code!);
          });
          child.stdin.end(
            JSON.stringify({
              url: process.env.INVITATION_BROWSER_URL,
              owner: token(f.owner),
              invitee: token(invitee),
              email: e,
            }),
          );
        });
        expect(result).toBe(0);
        expect((await membership.listActiveMemberships(invitee)).map((x) => x.workspaceId)).toEqual(
          [f.ws.id],
        );
      } finally {
        await app.close();
      }
    },
    90000,
  );
});

// PO-REMOVE-T1-2: the disposable-database guard. `project_ops` is the name
// dogfood and production also use, so the bare name must NOT be treated as
// disposable; only the CI-only marker PO_DISPOSABLE_DB=1 (set by the CI step /
// run.sh, never by an operator) makes it acceptable. This describe is top-level
// so it runs even when the destructive suite above self-skips (no DB URLs).
describe('PO-REMOVE-T1-2: disposable-database guard requires the CI-only marker', () => {
  const PROJECT_OPS_URL = 'postgresql://postgres:REMOVED@postgres:5432/project_ops?schema=public';
  const previousMarker = process.env.PO_DISPOSABLE_DB;
  afterEach(() => {
    if (previousMarker === undefined) delete process.env.PO_DISPOSABLE_DB;
    else process.env.PO_DISPOSABLE_DB = previousMarker;
  });
  it('refuses project_ops without PO_DISPOSABLE_DB=1, accepts it with the marker, and still refuses a foreign name', () => {
    // The shared name is refused without the marker, and the refusal names it.
    delete process.env.PO_DISPOSABLE_DB;
    expect(() => assertDisposableAdminDatabase(PROJECT_OPS_URL)).toThrow(/PO_DISPOSABLE_DB/);
    // A marker that is present but not exactly "1" is not the CI marker.
    process.env.PO_DISPOSABLE_DB = 'true';
    expect(() => assertDisposableAdminDatabase(PROJECT_OPS_URL)).toThrow(/PO_DISPOSABLE_DB/);
    // With the CI-only marker the shared name is accepted.
    process.env.PO_DISPOSABLE_DB = '1';
    expect(() => assertDisposableAdminDatabase(PROJECT_OPS_URL)).not.toThrow();
    // A *_test name is its own disposable marker: accepted without the env var.
    delete process.env.PO_DISPOSABLE_DB;
    expect(() =>
      assertDisposableAdminDatabase('postgresql://u@h:5432/scratch_test?schema=public'),
    ).not.toThrow();
    // A foreign name stays refused even WITH the marker (the marker is not a
    // blanket "yes" — it only unlocks the one shared CI name).
    process.env.PO_DISPOSABLE_DB = '1';
    expect(() =>
      assertDisposableAdminDatabase('postgresql://u@h:5432/project_ops_prod?schema=public'),
    ).toThrow();
  });
});

// PO-REMOVE-T1-3: the runbook statement allowlist must anchor the WHERE clause,
// not match the bound literals as substrings. A statement that keeps the bound
// literals but appends ` OR true` (or any trailing predicate) matches every row
// and must be refused before it ever reaches the writable admin connection.
describe('PO-REMOVE-T1-3: runbook statement guard anchors the WHERE clause', () => {
  const b = {
    ws: 'ws-11111111-1111-1111-1111-111111111111',
    user: 'user-22222222-2222-2222-2222-222222222222',
    sub: 'sub-33333333-3333-3333-3333-333333333333',
    email: 'Removed@Example.COM',
  };
  const wsLit = quote(b.ws);
  const userLit = quote(b.user);
  const subLit = quote(b.sub);
  const emailLit = quote(b.email.toUpperCase());
  const validUpdate =
    `UPDATE "memberships" SET "status" = 'REVOKED', "isDefault" = false, ` +
    `"revokedAt" = GREATEST("revokedAt", (clock_timestamp() AT TIME ZONE 'UTC')) ` +
    `WHERE "workspaceId" = ${wsLit} AND "userKey" IN (${userLit}, ${subLit})`;
  const lock =
    `SELECT "userKey" FROM "memberships" WHERE "workspaceId" = ${wsLit} ` +
    `AND "userKey" IN (${userLit}, ${subLit}) FOR UPDATE`;
  const invite =
    `UPDATE "workspace_invitations" SET "status" = 'revoked' WHERE "workspaceId" = ${wsLit} ` +
    `AND "email" = lower(${emailLit}) AND "status" = 'pending'`;

  it('accepts the exact runbook WHERE but refuses OR true and a trailing extra predicate', () => {
    // The exact runbook shapes are allowed.
    expect(() => assertRunbookStatementAllowed(validUpdate, b)).not.toThrow();
    expect(() => assertRunbookStatementAllowed(lock, b)).not.toThrow();
    expect(() => assertRunbookStatementAllowed(invite, b)).not.toThrow();
    // `OR true` keeps the bound literals as substrings but matches every row.
    expect(() => assertRunbookStatementAllowed(`${validUpdate} OR true`, b)).toThrow(/WHERE/);
    // A trailing extra predicate is not the exact bound shape either.
    expect(() =>
      assertRunbookStatementAllowed(`${validUpdate} AND "isDefault" = false`, b),
    ).toThrow(/WHERE/);
    // An OR that re-broadens to another subject is refused too.
    expect(() =>
      assertRunbookStatementAllowed(`${validUpdate} OR "userKey" = ${quote('someone-else')}`, b),
    ).toThrow(/WHERE/);
    // The same anchoring guards the membership lock and the invitation revoke.
    expect(() =>
      assertRunbookStatementAllowed(`${lock.replace(/ FOR UPDATE$/, '')} OR true FOR UPDATE`, b),
    ).toThrow(/WHERE/);
    expect(() => assertRunbookStatementAllowed(`${invite} OR true`, b)).toThrow(/WHERE/);
  });
});
