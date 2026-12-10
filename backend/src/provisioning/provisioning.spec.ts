import {
  Body,
  Controller,
  Get,
  INestApplication,
  Post,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost, Reflector } from '@nestjs/core';
import { PassportModule, PassportStrategy } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as passportJwt from 'passport-jwt';
import { PersonalAccessToken, Prisma, User, UserRole, WorkspaceRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';
import { AuditService } from '../audit/audit.service';
import { CreateAuditLogDto } from '../audit/dto/create-audit-log.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PatScope } from '../auth/guards/pat-scope.decorator';
import { PAT_ROUTE_UNMAPPED_MESSAGE } from '../auth/guards/pat-scope.guard';
import { PatService } from '../auth/pat/pat.service';
import { requestContext } from '../auth/web-app-session';
import { SentryFilter } from '../common/filters/sentry.filter';
import { MembershipService } from '../common/workspace/membership.service';
import { SkipWorkspaceMembership } from '../common/workspace/skip-workspace-membership.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { JtiReplayStore } from './jti-replay-store';
import { ProvisioningController } from './provisioning.controller';
import { ProvisioningAccessGuard } from './provisioning-access.guard';
import { ProvisioningService } from './provisioning.service';
import { withWorkspaceLockDouble } from '../test-compat/workspace-lock-double';

const SECRET = 'fictional-provisioning-secret';
const ORG = '11111111-1111-4111-8111-111111111111';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const OTHER_WORKSPACE = '33333333-3333-4333-8333-333333333333';
const LEGACY_ORG = '44444444-4444-4444-8444-444444444444';
const OTHER_ORG = '55555555-5555-4555-8555-555555555555';
const DANA_SUBJECT = 'idp-subject-dana';

// POREM-R4-1: the fence tests need a controllable database clock so a "queued
// ADD decided between two removals" is deterministic. The raw-SQL fake reads
// this for its `clock_timestamp()`; null means "real now".
let fakeNow: Date | null = null;

interface Row {
  id: string;
  orgId: string | null;
  slug: string;
  displayName: string;
  status: string;
  syncedAt?: Date;
}

interface MemberRow {
  userKey: string;
  workspaceId: string;
  role: string;
  status: string;
  isDefault?: boolean;
  revokedAt?: Date | null;
}

interface MemberWhere {
  userKey?: string;
  workspaceId?: string;
  status?: string | { not: string };
  role?: string | { not: string } | { in: string[] };
  revokedAt?: Date | { lt: Date };
}

function matchesMember(m: MemberRow, where: MemberWhere): boolean {
  if (where.userKey !== undefined && m.userKey !== where.userKey) return false;
  if (where.workspaceId !== undefined && m.workspaceId !== where.workspaceId) return false;
  if (typeof where.status === 'string' && m.status !== where.status) return false;
  if (typeof where.status === 'object' && m.status === where.status.not) return false;
  if (typeof where.role === 'string' && m.role !== where.role) return false;
  if (typeof where.role === 'object' && where.role !== null) {
    if ('in' in where.role && !where.role.in.includes(m.role)) return false;
    if ('not' in where.role && m.role === where.role.not) return false;
  }
  // POREM-R3-2: the conditional REVOKED -> ACTIVE flip filters on the row's
  // revoked instant. SQL `NULL < x` is never true: a tombstone with no stamp
  // matches nothing, exactly as the fake models it.
  if (where.revokedAt instanceof Date) {
    if (!(m.revokedAt instanceof Date) || m.revokedAt >= where.revokedAt) return false;
  } else if (where.revokedAt?.lt !== undefined) {
    if (!(m.revokedAt instanceof Date) || m.revokedAt >= where.revokedAt.lt) return false;
  }
  return true;
}

function uniqueError(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: '5.8.0',
  });
}

/** Only the Prisma calls these routes, PatService and the two guards make. */
function memoryPrisma() {
  const rows: Row[] = [];
  const members: MemberRow[] = [];
  const users: User[] = [];
  const tokens: PersonalAccessToken[] = [];
  const invitations: Array<Record<string, unknown>> = [];
  const db = {
    rows,
    members,
    users,
    tokens,
    invitations,
    workspace: {
      findUnique: async ({ where }: { where: { orgId?: string; id?: string; slug?: string } }) => {
        if (where.orgId) return rows.find((row) => row.orgId === where.orgId) ?? null;
        if (where.id) return rows.find((row) => row.id === where.id) ?? null;
        if (where.slug) return rows.find((row) => row.slug === where.slug) ?? null;
        return null;
      },
      create: async ({ data }: { data: Row }) => {
        if (
          rows.some(
            (row) =>
              row.id === data.id ||
              row.slug === data.slug ||
              (data.orgId != null && row.orgId === data.orgId),
          )
        ) {
          throw uniqueError();
        }
        const row: Row = {
          id: data.id,
          orgId: data.orgId ?? null,
          slug: data.slug,
          displayName: data.displayName,
          status: data.status ?? 'active',
          syncedAt: data.syncedAt,
        };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const row = rows.find((item) => item.id === where.id);
        if (!row) throw new Error('missing workspace');
        const nextSlug = data.slug ?? row.slug;
        if (rows.some((item) => item !== row && item.slug === nextSlug)) throw uniqueError();
        Object.assign(row, data);
        return row;
      },
    },
    membership: {
      // The membership guard's effective-role stamp (projectCaller) reads the
      // caller's row by primary key, joined to the workspace status.
      findUnique: async ({
        where,
      }: {
        where: { userKey_workspaceId: { userKey: string; workspaceId: string } };
      }) => {
        const m = members.find(
          (row) =>
            row.userKey === where.userKey_workspaceId.userKey &&
            row.workspaceId === where.userKey_workspaceId.workspaceId,
        );
        if (!m) return null;
        const workspace = rows.find((row) => row.id === m.workspaceId) ?? null;
        return { ...m, workspace: workspace ? { status: workspace.status } : null };
      },
      findFirst: async ({ where }: { where: MemberWhere }) =>
        members.find((m) => matchesMember(m, where)) ?? null,
      findMany: async ({ where }: { where: MemberWhere }) =>
        members.filter((m) => matchesMember(m, where)),
      count: async ({ where }: { where: MemberWhere }) =>
        members.filter((m) => matchesMember(m, where)).length,
      create: async ({ data }: { data: MemberRow }) => {
        if (members.some((m) => m.userKey === data.userKey && m.workspaceId === data.workspaceId)) {
          throw uniqueError();
        }
        const row: MemberRow = { ...data };
        members.push(row);
        return row;
      },
      // The sign-in reconcile (ensureEntitledWorkspace): upsert, then a
      // conditional updateMany on (userKey, workspaceId, role).
      upsert: async ({
        where,
        update,
        create,
      }: {
        where: { userKey_workspaceId: { userKey: string; workspaceId: string } };
        update: Partial<MemberRow>;
        create: MemberRow;
      }) => {
        const found = members.find(
          (m) =>
            m.userKey === where.userKey_workspaceId.userKey &&
            m.workspaceId === where.userKey_workspaceId.workspaceId,
        );
        if (found) return Object.assign(found, update);
        const row: MemberRow = { ...create };
        members.push(row);
        return row;
      },
      updateMany: async ({ where, data }: { where: MemberWhere; data: Partial<MemberRow> }) => {
        const hits = members.filter((m) => matchesMember(m, where));
        hits.forEach((m) => Object.assign(m, data));
        return { count: hits.length };
      },
      deleteMany: async ({ where }: { where: { userKey: string; workspaceId: string } }) => {
        let count = 0;
        for (let i = members.length - 1; i >= 0; i -= 1) {
          if (
            members[i].userKey === where.userKey &&
            members[i].workspaceId === where.workspaceId
          ) {
            members.splice(i, 1);
            count += 1;
          }
        }
        return { count };
      },
    },
    user: {
      findFirst: async ({ where }: { where: { OR: Array<Record<string, unknown>> } }) =>
        users.find((user) =>
          where.OR.some((clause) =>
            Object.entries(clause).every(([key, value]) => (user as never)[key] === value),
          ),
        ) ?? null,
      // PO-HOOK-LAST-OWNER-1: supports the usable-staff count shape
      // { AND: [{ isActive: true }, { OR: [{ keycloakId: { in } },
      // { keycloakId: null, id: { in } }] }] } from last-owner.ts helpers.
      count: async ({ where }: { where: { AND: Array<Record<string, unknown>> } }) =>
        users.filter((user) =>
          where.AND.every((clause) => {
            if ('isActive' in clause) return user.isActive === clause.isActive;
            const or = clause.OR as Array<Record<string, unknown>>;
            return or.some((c) =>
              Object.entries(c).every(([key, value]) =>
                value !== null && typeof value === 'object' && 'in' in value
                  ? (value as { in: string[] }).in.includes(String((user as never)[key]))
                  : (user as never)[key] === value,
              ),
            );
          }),
        ).length,
    },
    personalAccessToken: {
      create: async ({ data }: { data: Partial<PersonalAccessToken> }) => {
        const row = {
          id: `pat-${tokens.length + 1}`,
          workspaceId: data.workspaceId ?? null,
          userId: data.userId,
          name: data.name,
          prefix: data.prefix ?? 'po_pat_',
          tokenHash: data.tokenHash,
          scopes: data.scopes ?? [],
          lastUsedAt: null,
          expiresAt: data.expiresAt ?? null,
          createdAt: new Date(),
          revokedAt: null,
        } as PersonalAccessToken;
        tokens.push(row);
        return row;
      },
      findMany: async ({ where }: { where: { revokedAt: null } }) =>
        tokens
          .filter((token) => (where.revokedAt === null ? token.revokedAt === null : true))
          .map((token) => ({ ...token, user: users.find((user) => user.id === token.userId) })),
      update: async ({ where, data }: { where: { id: string }; data: object }) => {
        const token = tokens.find((item) => item.id === where.id);
        if (!token) throw new Error('missing token');
        return Object.assign(token, data);
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { userId: string; revokedAt: null; OR: Array<{ workspaceId: string | null }> };
        data: Partial<PersonalAccessToken>;
      }) => {
        const hits = tokens.filter(
          (token) =>
            token.userId === where.userId &&
            token.revokedAt === null &&
            where.OR.some((clause) => clause.workspaceId === token.workspaceId),
        );
        hits.forEach((token) => Object.assign(token, data));
        return { count: hits.length };
      },
    },
    // PO-REMOVE-2B: removal revokes that person's pending invitations for the
    // workspace, so a link issued before the removal can no longer be accepted.
    workspaceInvitation: {
      updateMany: async ({ where, data }: { where: any; data: { status: string } }) => {
        let count = 0;
        for (const inv of invitations) {
          if (
            inv.workspaceId === where.workspaceId &&
            inv.email === where.email &&
            inv.status === where.status
          ) {
            Object.assign(inv, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    // POREM-R3-1/R3-2/R4-1/R4-6: endWorkspaceMembership tombstones with raw SQL
    // and removeMember inserts a tombstone for a subject with no row. The fake
    // reads the SHAPE of the statement (does it stamp? with GREATEST? skip
    // already-REVOKED rows?) so a fence/stamp test FAILS if the production SQL
    // drops the stamp, the GREATEST, or re-adds the status filter (POREM-R4-7).
    $executeRaw: async (strings: any, ...values: any[]) => {
      const sql = String.raw({ raw: strings });
      if (!sql.includes("'REVOKED'")) return 0;
      const stamps = /"revokedAt"\s*=/.test(sql);
      const usesGreatest = /GREATEST\s*\(/i.test(sql);
      const skipsRevoked = /status\s*<>\s*'REVOKED'/i.test(sql);
      const now = fakeNow ?? new Date();
      const maxOf = (dates: Date[]) => new Date(Math.max(...dates.map((d) => d.getTime())));
      if (sql.includes('INSERT INTO memberships')) {
        // POREM-R4-6: removal of a subject with no row inserts a REVOKED
        // tombstone (lowest role, not default, stamped); ON CONFLICT does
        // nothing and the caller's UPDATE then moves the fence.
        const [userKey, workspaceId, eventAt] =
          values.length >= 3
            ? [values[0] as string, values[1] as string, values[2] as Date]
            : [values[0] as string, values[1] as string, undefined];
        if (members.some((m) => m.userKey === userKey && m.workspaceId === workspaceId)) return 0;
        const cands = [now, ...(eventAt ? [eventAt] : [])];
        members.push({
          userKey,
          workspaceId,
          role: 'GUEST',
          status: 'REVOKED',
          isDefault: false,
          revokedAt: stamps ? (usesGreatest ? maxOf(cands) : now) : null,
        });
        return 1;
      }
      const [userKey, workspaceId, eventAt] =
        values.length >= 3
          ? [values[1] as string, values[2] as string, values[0] as Date]
          : [values[0] as string, values[1] as string, undefined];
      let count = 0;
      for (const m of members) {
        if (m.userKey !== userKey || m.workspaceId !== workspaceId) continue;
        if (skipsRevoked && m.status === 'REVOKED') continue;
        m.status = 'REVOKED';
        m.isDefault = false;
        if (stamps) {
          const cands = [
            now,
            ...(eventAt ? [eventAt] : []),
            ...(usesGreatest && m.revokedAt ? [m.revokedAt] : []),
          ];
          m.revokedAt = usesGreatest ? maxOf(cands) : now;
        }
        count += 1;
      }
      return count;
    },
    // POREM-N1: the removal locks the membership row before it stamps. A row
    // lock is a no-op in this fake; the real-lock proof (two connections on
    // PostgreSQL) is in tests/integration/invitations.
    $queryRaw: async (strings: any, ...values: any[]) => {
      const sql = String.raw({ raw: strings });
      // POREM-R5-4: the future bound is asked of the DATABASE clock. The fake's
      // database clock is `fakeNow`; the bound is read from the statement, so
      // a different interval in the production SQL changes these answers.
      const bound = /clock_timestamp\(\) \+ interval '(\d+) seconds'/.exec(sql);
      if (bound) {
        const dbNow = (fakeNow ?? new Date()).getTime();
        return [{ ahead: (values[0] as Date).getTime() > dbNow + Number(bound[1]) * 1000 }];
      }
      return [];
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
  };
  // PO-231: the sign-in lock statement answers from `workspace.findUnique`.
  return withWorkspaceLockDouble(db);
}

function sign(
  options: jsonwebtoken.SignOptions = {},
  payload: Record<string, unknown> = { jti: randomUUID() },
): string {
  return jsonwebtoken.sign({ sub: 'ops-center', ...payload }, SECRET, {
    algorithm: 'HS256',
    audience: 'project-ops',
    issuer: 'ops-center',
    expiresIn: 60,
    ...options,
  });
}

/**
 * A user session JWT for the probe Passport strategy below (NOT the service
 * token: no Ops-Center issuer or audience). Used where a test proves a
 * workspaces-route behaviour that a PAT is not allowed to reach.
 */
function sessionJwt(): string {
  return jsonwebtoken.sign({ sub: 'u-session' }, SECRET, { algorithm: 'HS256', expiresIn: 60 });
}

/**
 * A workspace-scoped user route, behind the app's real auth and workspace
 * guards. The two handlers carry a PAT resource mapping (PO-CDX30-A1): the
 * deny-unmapped refusal must not fire on this probe, and the mapped scope
 * rule (read: for GET, write: for POST) still applies to PATs.
 */
@Controller('probe/workspaces/:workspaceId')
@UseGuards(JwtAuthGuard, WorkspaceMembershipGuard)
class ProbeController {
  @Get()
  @PatScope('projects')
  read() {
    return { ok: true };
  }

  @Post()
  @PatScope('projects')
  write() {
    return { ok: true };
  }
}

/**
 * PO-CDX30-A1 deny-unmapped: an undecorated workspace-scoped controller. A
 * PAT must be refused on it even though the workspace lock and membership
 * checks would pass; the session route is unaffected.
 */
@Controller('probe2/workspaces/:workspaceId')
@UseGuards(JwtAuthGuard)
class ProbeUnmappedController {
  @Get()
  read() {
    return { ok: true };
  }
}

/**
 * Minimal Passport JWT strategy for the probe routes: resolves any session
 * token to a fixed user so JwtAuthGuard's `super.canActivate` (Passport)
 * succeeds for the "session user" half of the deny-unmapped test.
 */
class ProbeJwtStrategy extends PassportStrategy(passportJwt.Strategy) {
  name = 'jwt';
  constructor() {
    super({
      secretOrKey: SECRET,
      jwtFromRequest: (req: any) => req?.headers?.authorization?.split(' ')[1] ?? null,
    });
  }
  validate(_payload: unknown) {
    return { id: 'u-session', email: 'session@example.com' };
  }
}

/** PO-CDX30-A1 mapped: a route whose controller declares a PAT resource. */
@Controller('probe4/workspaces')
@UseGuards(JwtAuthGuard, WorkspaceMembershipGuard)
class ProbeMappedController {
  @Post()
  @SkipWorkspaceMembership()
  @PatScope('projects')
  create(@Body() body: object) {
    return { ok: true, body };
  }
}

describe('provisioning workspaces API', () => {
  const originalTenancy = process.env.PROJECT_OPS_TENANCY_ENABLED;
  const env: Record<string, string> = {};
  const db = memoryPrisma();
  const config = {
    get: (key: string, fallback?: unknown) => env[key] ?? fallback,
  } as unknown as ConfigService;
  const membership = new MembershipService(db as never, config);
  const pats = new PatService(db as never, membership);
  const mintFixturePat = pats.create.bind(pats);
  pats.create = (...args) =>
    requestContext.run({ request: { callerClass: 'H1' } as any }, () => mintFixturePat(...args));
  const auditRows: CreateAuditLogDto[] = [];
  const audit = {
    log: async (dto: CreateAuditLogDto) => {
      auditRows.push(dto);
      return null;
    },
  };
  const workspacesService = { create: jest.fn(), rename: jest.fn() };
  let app: INestApplication;

  const server = () => app.getHttpServer();
  const auth = (token = sign()) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [
        ProvisioningController,
        ProbeController,
        ProbeUnmappedController,
        ProbeMappedController,
        WorkspacesController,
      ],
      providers: [
        ProbeJwtStrategy,
        ProvisioningAccessGuard,
        ProvisioningService,
        JwtAuthGuard,
        WorkspaceMembershipGuard,
        { provide: JtiReplayStore, useFactory: () => new JtiReplayStore() },
        { provide: PrismaService, useValue: db },
        { provide: MembershipService, useValue: membership },
        { provide: PatService, useValue: pats },
        { provide: AuditService, useValue: audit },
        { provide: WorkspacesService, useValue: workspacesService },
        { provide: ConfigService, useValue: config },
        Reflector,
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    const adapterHost = app.get(HttpAdapterHost);
    app.useGlobalFilters(new SentryFilter(adapterHost));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (originalTenancy === undefined) delete process.env.PROJECT_OPS_TENANCY_ENABLED;
    else process.env.PROJECT_OPS_TENANCY_ENABLED = originalTenancy;
  });

  beforeEach(() => {
    workspacesService.create.mockReset();
    workspacesService.rename.mockReset();
    fakeNow = null;
    db.rows.splice(0, db.rows.length);
    db.members.splice(0, db.members.length);
    db.users.splice(0, db.users.length);
    db.tokens.splice(0, db.tokens.length);
    db.invitations.splice(0, db.invitations.length);
    auditRows.splice(0, auditRows.length);
    for (const key of Object.keys(env)) delete env[key];
    env.PROVISIONING_ENABLED = 'true';
    env.PROVISIONING_JWT_SECRET = SECRET;
    env.PROVISIONING_JWT_AUDIENCE = 'project-ops';
    delete process.env.PROJECT_OPS_TENANCY_ENABLED;
  });

  /** What Ops-Center sends (backend/provisioning/targets.py). */
  const contractBody = {
    org_id: ORG,
    slug: 'acme',
    display_name: 'Acme',
    plan_tier: 'team',
    entitlements: ['project-ops', 'project-ops.time-tracking'],
    owner: { subject: DANA_SUBJECT, email: 'dana@example.com' },
    timezone: 'America/New_York',
  };

  const legacyBody = {
    org_id: ORG,
    workspace_id: WORKSPACE,
    slug: 'acme',
    display_name: 'Acme',
  };

  async function provision(body: object = contractBody): Promise<string> {
    const created = await request(server())
      .post('/api/v1/provisioning/workspaces')
      .set(auth())
      .set('Idempotency-Key', `${ORG}:project-ops`)
      .send(body)
      .expect(201);
    return created.body.workspace_id;
  }

  function addDana(): User {
    const dana = {
      id: 'user-dana',
      email: 'dana@example.com',
      username: 'dana',
      firstName: 'Dana',
      lastName: 'Example',
      role: UserRole.CLIENT,
      keycloakId: DANA_SUBJECT,
      isActive: true,
    } as User;
    db.users.push(dana);
    return dana;
  }

  // PO-HOOK-LAST-OWNER-1: seat a second staff member (active user behind the
  // key, ACTIVE membership) so a removal is no longer the last one standing.
  function seatStaff(subject: string, workspaceId: string, role: string): void {
    if (!db.users.some((u) => u.keycloakId === subject)) {
      db.users.push({
        id: `user-${subject}`,
        email: `${subject}@example.com`,
        keycloakId: subject,
        isActive: true,
      } as User);
    }
    db.members.push({ userKey: subject, workspaceId, role, status: 'ACTIVE' });
  }

  describe('flag off', () => {
    it('answers 404 on every route, old and new, even with a valid service token', async () => {
      env.PROVISIONING_ENABLED = 'false';
      const base = '/api/v1/provisioning/workspaces';
      const calls = [
        () => request(server()).post(base).send(contractBody),
        () => request(server()).post(base).send(legacyBody),
        () => request(server()).get(base).query({ org_id: ORG }),
        () => request(server()).patch(base).send({ org_id: ORG, status: 'suspended' }),
        () => request(server()).get(`${base}/${WORKSPACE}`),
        () => request(server()).patch(`${base}/${WORKSPACE}`).send({ state: 'suspended' }),
        () => request(server()).delete(`${base}/${WORKSPACE}/members/${DANA_SUBJECT}`),
      ];
      for (const call of calls) {
        const response = await call().set(auth());
        expect(response.status).toBe(404);
      }
      // Unset is the same as off.
      delete env.PROVISIONING_ENABLED;
      const unset = await request(server()).post(base).set(auth()).send(contractBody);
      expect(unset.status).toBe(404);
      expect(db.rows).toHaveLength(0);
    });
  });

  describe('POST', () => {
    it('creates a workspace for an org with no owner row', async () => {
      const response = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .set('Idempotency-Key', `${ORG}:project-ops`)
        .send({
          ...contractBody,
          owner: { subject: '', email: '' },
        });
      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({ org_id: ORG, slug: 'acme' });
      expect(db.rows).toHaveLength(1);
      expect(db.users).toHaveLength(0);
      expect(db.members).toHaveLength(0);
    });

    it('ignores future fields both at the top level and inside owner', async () => {
      const response = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .set('Idempotency-Key', `${ORG}:project-ops`)
        .send({
          ...contractBody,
          template_set_version: { future: ['any shape'] },
          owner: { ...contractBody.owner, future_identity: { nested: true } },
        });
      expect(response.status).toBe(201);
      expect(db.rows).toHaveLength(1);
      expect(db.rows[0]).toMatchObject({ orgId: ORG, slug: 'acme' });
      expect(JSON.stringify(db.rows)).not.toContain('future');
      expect(JSON.stringify(response.body)).not.toContain('future');
    });

    it('accepts null plan, no owner or timezone, and empty entitlements', async () => {
      const response = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .set('Idempotency-Key', `${ORG}:project-ops`)
        .send({
          org_id: ORG,
          slug: 'example-org',
          display_name: 'Example Organization',
          plan_tier: null,
          entitlements: [],
        });
      expect(response.status).toBe(201);
      expect(db.rows).toHaveLength(1);
      expect(db.users).toHaveLength(0);
      expect(db.members).toHaveLength(0);
    });

    it('accepts owner fields when each is absent', async () => {
      await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send({ ...legacyBody, owner: {} })
        .expect(201);
      expect(db.users).toHaveLength(0);
      expect(db.members).toHaveLength(0);
    });

    it('cuts a long display name before storing it', async () => {
      await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send({ ...legacyBody, display_name: 'E'.repeat(121) })
        .expect(201);
      expect(db.rows[0].displayName).toHaveLength(120);
    });

    it.each([
      ['invalid org_id', { ...legacyBody, org_id: 'not-a-uuid' }],
      ['missing slug', { org_id: ORG, display_name: 'Example Organization' }],
      ['empty slug', { ...legacyBody, slug: ' ' }],
      ['missing display_name', { org_id: ORG, slug: 'example-org' }],
      ['empty display_name', { ...legacyBody, display_name: ' ' }],
    ])('refuses %s', async (_reason, body) => {
      await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send(body)
        .expect(400);
      expect(db.rows).toHaveLength(0);
    });

    it('refuses a mismatched Idempotency-Key', async () => {
      await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .set('Idempotency-Key', `${OTHER_ORG}:project-ops`)
        .send(contractBody)
        .expect(400);
      expect(db.rows).toHaveLength(0);
    });

    it('accepts the full Ops-Center body and answers a healthy workspace', async () => {
      const response = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .set('Idempotency-Key', `${ORG}:project-ops`)
        .send(contractBody);
      expect(response.status).toBe(201);
      expect(response.body.workspace_id).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/);
      expect(response.body.status).toBe('active');
      expect(response.body).toMatchObject({ org_id: ORG, slug: 'acme', display_name: 'Acme' });
      expect(db.rows).toHaveLength(1);
      // The owner subject is an OWNER of the new workspace before they ever sign in.
      expect(db.members).toEqual([
        {
          userKey: DANA_SUBJECT,
          workspaceId: response.body.workspace_id,
          role: 'OWNER',
          status: 'ACTIVE',
          isDefault: true,
        },
      ]);
      // The owner's email is not stored anywhere.
      expect(JSON.stringify(db.rows)).not.toContain('dana@example.com');
      expect(JSON.stringify(db.members)).not.toContain('dana@example.com');
      expect(JSON.stringify(auditRows)).not.toContain('dana@example.com');
      expect(JSON.stringify(response.body)).not.toContain('dana@example.com');
    });

    it('returns the same workspace when the same org is sent again, even with a changed body', async () => {
      const first = await provision();
      // A second workspace that already holds the slug the replay asks for.
      await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send({ ...contractBody, org_id: OTHER_ORG, slug: 'taken' })
        .expect(201);

      const again = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .set('Idempotency-Key', `${ORG}:project-ops`)
        .send({
          ...contractBody,
          slug: 'taken',
          display_name: 'Acme Renamed',
          plan_tier: 'business',
          entitlements: [],
        });
      expect(again.status).toBe(200);
      expect(again.body.workspace_id).toBe(first);
      expect(again.body.status).toBe('active');
      expect(again.body.slug).toBe('acme');
      expect(again.body.display_name).toBe('Acme Renamed');
      expect(db.rows).toHaveLength(2);
    });

    it('still accepts the earlier body with workspace_id and keeps the first id', async () => {
      const first = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send(legacyBody);
      expect(first.status).toBe(201);
      expect(first.body.workspace_id).toBe(WORKSPACE);

      const second = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send({ ...legacyBody, workspace_id: OTHER_WORKSPACE, display_name: 'Acme Updated' });
      expect(second.status).toBe(200);
      expect(second.body.workspace_id).toBe(WORKSPACE);
      expect(second.body.display_name).toBe('Acme Updated');
    });

    it('still refuses an unknown field on the user-facing workspace create route', async () => {
      addDana();
      // The create route is a session action (a PAT is refused on the whole
      // workspaces controller, asserted below), so the unknown-field refusal
      // is proved with a session JWT: the global pipe answers 400, nothing stored.
      const refused = await request(server())
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${sessionJwt()}`)
        .send({ displayName: 'Example Organization', surprise: true });
      expect(refused.status).toBe(400);
      expect(refused.body.message).toEqual(['property surprise should not exist']);
      expect(db.rows).toHaveLength(0);
      expect(workspacesService.create).not.toHaveBeenCalled();
    });

    it('PO-CDX30-A1: a PAT, read-only or write, gets 403 PAT_ROUTE_UNMAPPED on POST /workspaces and PATCH /workspaces/:id', async () => {
      const dana = addDana();
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: WORKSPACE,
        role: 'OWNER',
        status: 'ACTIVE',
      });
      const readOnly = await pats.create(dana, {
        name: 'Example read-only',
        workspaceId: WORKSPACE,
      });
      const write = await pats.create(dana, {
        name: 'Example write',
        workspaceId: WORKSPACE,
        scopes: [
          'read:projects',
          'write:projects',
          'read:organizations',
          'write:organizations',
          'write:tasks',
          'write:billing',
        ],
      });
      for (const pat of [readOnly, write]) {
        // A valid body, so nothing but the PAT rule can refuse it.
        const created = await request(server())
          .post('/api/v1/workspaces')
          .set('Authorization', `Bearer ${pat.plaintext}`)
          .send({ displayName: 'Example Organization' });
        expect(created.status).toBe(403);
        expect(created.body.message).toBe(PAT_ROUTE_UNMAPPED_MESSAGE);

        const renamed = await request(server())
          .patch(`/api/v1/workspaces/${WORKSPACE}`)
          .set('Authorization', `Bearer ${pat.plaintext}`)
          .send({ displayName: 'Renamed Organization' });
        expect(renamed.status).toBe(403);
        expect(renamed.body.message).toBe(PAT_ROUTE_UNMAPPED_MESSAGE);
      }
      expect(workspacesService.create).not.toHaveBeenCalled();
      expect(workspacesService.rename).not.toHaveBeenCalled();
      expect(db.rows).toHaveLength(0);

      // The same create call from a session user reaches the service.
      await request(server())
        .post('/api/v1/workspaces')
        .set('Authorization', `Bearer ${sessionJwt()}`)
        .send({ displayName: 'Example Organization' })
        .expect(201);
      expect(workspacesService.create).toHaveBeenCalledTimes(1);
    });

    it('PO-CDX30-A1: a PAT on an undecorated route is refused (deny unmapped), not a session user', async () => {
      const dana = addDana();
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: WORKSPACE,
        role: 'MEMBER',
        status: 'ACTIVE',
      });
      const pat = await pats.create(dana, { name: 'Example PAT', workspaceId: WORKSPACE });
      const refused = await request(server())
        .get(`/api/v1/probe2/workspaces/${WORKSPACE}`)
        .set('Authorization', `Bearer ${pat.plaintext}`);
      expect(refused.status).toBe(403);
      expect(refused.body.message).toBe(
        'This token cannot call routes that are not mapped to a scope resource.',
      );
      // The same route still answers a session user (session auth is unaffected).
      const session = await request(server())
        .get(`/api/v1/probe2/workspaces/${WORKSPACE}`)
        .set('Authorization', `Bearer ${sign()}`)
        .expect(200);
      expect(session.body).toEqual({ ok: true });
    });

    it('PO-CDX30-A1: a mapped route enforces the resource scope for a PAT', async () => {
      const dana = addDana();
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: WORKSPACE,
        role: 'MEMBER',
        status: 'ACTIVE',
      });
      const pat = await pats.create(dana, {
        name: 'Example PAT',
        scopes: ['write:projects'],
        workspaceId: WORKSPACE,
      });
      const first = await request(server())
        .post('/api/v1/probe4/workspaces')
        .set('Authorization', `Bearer ${pat.plaintext}`)
        .send({ displayName: 'Example' });
      expect(first.status).toBe(201);
      const wrong = await pats.create(dana, {
        name: 'Example tasks',
        scopes: ['write:tasks'],
        workspaceId: WORKSPACE,
      });
      const refused = await request(server())
        .post('/api/v1/probe4/workspaces')
        .set('Authorization', `Bearer ${wrong.plaintext}`)
        .send({ displayName: 'Example' });
      expect(refused.status).toBe(403);
      expect(refused.body.message).toBe('This token is read-only and cannot change data.');
    });

    it('returns 409 when a new org asks for a slug another org holds', async () => {
      await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send({ ...legacyBody, org_id: LEGACY_ORG, workspace_id: LEGACY_ORG })
        .expect(201);
      const conflict = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send(legacyBody);
      expect(conflict.status).toBe(409);
      expect(conflict.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(conflict.body.detail).toMatch(/slug/i);
    });

    it('adopts an entitled workspace whose id is the org UUID instead of minting another', async () => {
      db.rows.push({
        id: LEGACY_ORG,
        orgId: null,
        slug: 'legacy',
        displayName: 'Legacy',
        status: 'active',
      });
      const adopted = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send({ ...contractBody, org_id: LEGACY_ORG, slug: 'legacy' });
      expect(adopted.status).toBe(200);
      expect(adopted.body.workspace_id).toBe(LEGACY_ORG);
      expect(adopted.body.org_id).toBe(LEGACY_ORG);
      expect(db.rows).toHaveLength(1);
    });
  });

  describe('POST owner', () => {
    const SIGN_IN_ENV = () => {
      env.PROJECT_OPS_TENANCY_ENABLED = 'true';
      env.DEFAULT_WORKSPACE_ID = OTHER_WORKSPACE;
    };
    const danaRow = (id: string) =>
      db.members.find((m) => m.userKey === DANA_SUBJECT && m.workspaceId === id);
    const post = (body: object) =>
      request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .set('Idempotency-Key', `${ORG}:project-ops`)
        .send(body);
    const addMember = (id: string, subject: string, eventAt?: string, role?: string) =>
      request(server())
        .post(`/api/v1/provisioning/workspaces/${id}/members/${encodeURIComponent(subject)}`)
        .set(auth())
        .send({ ...(role ? { role } : {}), eventAt: eventAt ?? new Date().toISOString() });
    const remove = (id: string, subject: string) =>
      request(server())
        .delete(`/api/v1/provisioning/workspaces/${id}/members/${encodeURIComponent(subject)}`)
        .set(auth());

    it('leaves an existing ACTIVE MEMBER a MEMBER: no write, no audit row', async () => {
      const id = await provision({ ...contractBody, owner: {} });
      addDana();
      db.members.push({ userKey: DANA_SUBJECT, workspaceId: id, role: 'MEMBER', status: 'ACTIVE' });
      const before = JSON.stringify(db.members);

      const replay = await post(contractBody);
      expect(replay.status).toBe(200);
      expect(replay.body.workspace_id).toBe(id);
      expect(JSON.stringify(db.members)).toBe(before);
      expect(danaRow(id)).toMatchObject({ role: 'MEMBER', status: 'ACTIVE' });
      expect(auditRows).toHaveLength(0);
    });

    it('cannot re-promote through a delayed POST after a fresh entitlement demoted the owner', async () => {
      // Provisioning created Dana as OWNER; she signs in and Ops-Center,
      // asked fresh, now says MEMBER: the sign-in demotes her.
      const id = await provision(contractBody);
      const dana = addDana();
      expect(danaRow(id)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
      expect(auditRows).toHaveLength(1);
      SIGN_IN_ENV();
      await membership.ensureEntitledWorkspace(dana, ORG, WorkspaceRole.MEMBER, null, {
        freshRole: async () => WorkspaceRole.MEMBER,
      });
      expect(danaRow(id)).toMatchObject({ role: 'MEMBER', status: 'ACTIVE' });

      // A delayed or retried provisioning POST, still naming Dana as owner,
      // carries no ownership revision: it must not undo the demotion.
      await post(contractBody).expect(200);
      expect(danaRow(id)).toMatchObject({ role: 'MEMBER', status: 'ACTIVE' });
      expect(db.members).toHaveLength(1);
      expect(auditRows).toHaveLength(1);

      // Nor does a replayed owner bearer at sign-in.
      await membership.ensureEntitledWorkspace(dana, ORG, WorkspaceRole.OWNER);
      expect(danaRow(id)).toMatchObject({ role: 'MEMBER', status: 'ACTIVE' });
    });

    it('is not demoted by a replayed member bearer unless the fresh entitlement says member', async () => {
      const id = await provision(contractBody);
      const dana = addDana();
      SIGN_IN_ENV();

      // A cached decision from before the transfer says MEMBER; Ops-Center,
      // asked fresh, says OWNER: nothing changes.
      const freshOwner = jest.fn(async () => WorkspaceRole.OWNER);
      await membership.ensureEntitledWorkspace(dana, ORG, WorkspaceRole.MEMBER, null, {
        freshRole: freshOwner,
      });
      expect(freshOwner).toHaveBeenCalledTimes(1);
      expect(danaRow(id)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
    });

    it('creates the membership for a subject who has not signed in yet, as their default when it is their first', async () => {
      db.members.push({
        userKey: 'idp-subject-erin',
        workspaceId: OTHER_WORKSPACE,
        role: 'MEMBER',
        status: 'ACTIVE',
        isDefault: true,
      });
      const id = await provision({ ...contractBody, owner: { subject: 'idp-subject-erin' } });
      expect(db.members.find((m) => m.workspaceId === id)).toEqual({
        userKey: 'idp-subject-erin',
        workspaceId: id,
        role: 'OWNER',
        status: 'ACTIVE',
        isDefault: false,
      });
      expect(auditRows).toEqual([
        expect.objectContaining({
          workspaceId: id,
          action: 'CREATE',
          resource: 'Membership',
          resourceId: 'idp-subject-erin',
          details: { actor: 'ops-center-provisioning', from: null, to: 'OWNER' },
        }),
      ]);
      expect(auditRows[0].userId).toBeUndefined();
      // The other workspace's row is not touched.
      expect(db.members.find((m) => m.workspaceId === OTHER_WORKSPACE)).toMatchObject({
        role: 'MEMBER',
        isDefault: true,
      });
    });

    it('changes nothing and writes no audit row when the subject is already OWNER', async () => {
      const id = await provision(contractBody);
      expect(auditRows).toHaveLength(1);
      const before = JSON.stringify(db.members);

      await post(contractBody).expect(200);
      await post({ ...contractBody, owner: { subject: `  ${DANA_SUBJECT}  ` } }).expect(200);
      expect(JSON.stringify(db.members)).toBe(before);
      expect(auditRows).toHaveLength(1);
      expect(danaRow(id)).toMatchObject({ role: 'OWNER' });
    });

    it('never reactivates or promotes a SUSPENDED membership', async () => {
      const id = await provision({ ...contractBody, owner: {} });
      for (const role of ['MEMBER', 'OWNER']) {
        db.members.splice(0, db.members.length);
        auditRows.splice(0, auditRows.length);
        db.members.push({ userKey: DANA_SUBJECT, workspaceId: id, role, status: 'SUSPENDED' });

        await post(contractBody).expect(200);
        expect(db.members).toEqual([
          { userKey: DANA_SUBJECT, workspaceId: id, role, status: 'SUSPENDED' },
        ]);
        expect(auditRows).toHaveLength(0);
      }
    });

    it('PO-REMOVE-2A: a replayed/delayed workspace POST leaves a REVOKED row REVOKED', async () => {
      // HIGH-1: the workspace upsert is the idempotent create-or-update; its
      // body has no ownership revision and its Idempotency-Key is fixed, so a
      // retried or routine POST that still names the removed subject as owner
      // must NOT undo a removal. DELETE writes the tombstone; the same POST
      // replayed afterwards leaves it REVOKED and writes no audit row.
      const id = await provision(contractBody);
      addDana();
      // PO-HOOK-LAST-OWNER-1: Dana is no longer the last active owner, so the
      // removal itself stays lawful and this test keeps its subject.
      seatStaff('idp-subject-co-owner', id, 'OWNER');
      expect(danaRow(id)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
      await remove(id, DANA_SUBJECT).expect(204);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
      const auditAfterRemoval = auditRows.length;

      // A fresh service token (the guard rejects a replayed jti, not a retried
      // command): the POST still names Dana as owner.
      await post(contractBody).expect(200);
      expect(danaRow(id)).toMatchObject({ role: 'OWNER', status: 'REVOKED' });
      expect(db.members).toHaveLength(2);
      expect(auditRows).toHaveLength(auditAfterRemoval);
    });

    it('PO-REMOVE-4: the explicit add-member route flips a REVOKED membership back to ACTIVE OWNER', async () => {
      // The sanctioned Ops-Center way back is the dedicated, ordered add-member
      // route, not the workspace upsert: it flips the tombstone to ACTIVE at
      // OWNER, audited as a write from REVOKED. A second add changes nothing.
      // POREM-R3-2: the add carries an eventAt strictly later than the row's
      // revokedAt — the ordering that makes a replay of an older add refuse.
      const id = await provision({ ...contractBody, owner: {} });
      for (const role of ['MEMBER', 'OWNER']) {
        db.members.splice(0, db.members.length);
        auditRows.splice(0, auditRows.length);
        db.members.push({
          userKey: DANA_SUBJECT,
          workspaceId: id,
          role,
          status: 'REVOKED',
          revokedAt: new Date(Date.now() - 60_000),
        });

        await addMember(id, DANA_SUBJECT).expect(200);
        expect(db.members).toEqual([
          {
            userKey: DANA_SUBJECT,
            workspaceId: id,
            role: 'OWNER',
            status: 'ACTIVE',
            revokedAt: null,
          },
        ]);
        expect(auditRows).toHaveLength(1);
        expect(auditRows[0].details).toMatchObject({
          actor: 'ops-center-provisioning',
          from: 'REVOKED',
          to: 'OWNER',
        });

        await addMember(id, DANA_SUBJECT).expect(200);
        expect(db.members).toHaveLength(1);
        expect(auditRows).toHaveLength(1);
      }
    });

    it('POREM-R3-2: a replayed ADD older than the removal answers 409 and the row stays REVOKED', async () => {
      // The ordering rule: nothing issued before the removal's instant may
      // bring the row back. ADD (decided before the removal), REMOVE, then the
      // same ADD replayed — even with a fresh service JWT — must refuse with
      // the stable code and leave the tombstone REVOKED. A NEWER add works.
      const id = await provision(contractBody);
      addDana();
      // PO-HOOK-LAST-OWNER-1: keep a co-owner so the DELETE below (the
      // scenario's premise) is not itself refused as the last-admin removal.
      seatStaff('idp-subject-co-owner', id, 'OWNER');
      expect(danaRow(id)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
      const oldEvent = new Date(Date.now() - 60_000).toISOString();
      await remove(id, DANA_SUBJECT).expect(204);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
      const auditAfterRemoval = auditRows.length;

      const stale = await addMember(id, DANA_SUBJECT, oldEvent);
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('stale_membership_event');
      expect(danaRow(id)).toMatchObject({ role: 'OWNER', status: 'REVOKED' });

      // A retry of the same ADD with a fresh service JWT changes nothing.
      const retry = await addMember(id, DANA_SUBJECT, oldEvent);
      expect(retry.status).toBe(409);
      expect(retry.body.code).toBe('stale_membership_event');
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
      expect(auditRows).toHaveLength(auditAfterRemoval);

      // The sanctioned way back: an add decided AFTER the removal.
      await addMember(id, DANA_SUBJECT, new Date(Date.now() + 1_000).toISOString()).expect(200);
      expect(danaRow(id)).toMatchObject({ role: 'OWNER', status: 'ACTIVE', revokedAt: null });
    });

    it('POREM-R3-2: a REVOKED row with no revokedAt stamp is refused (409)', async () => {
      // Nothing is strictly later than nothing: an unstampable tombstone never
      // flips through the add route.
      const id = await provision({ ...contractBody, owner: {} });
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: id,
        role: 'MEMBER',
        status: 'REVOKED',
      });
      const res = await addMember(id, DANA_SUBJECT);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('stale_membership_event');
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
    });

    it('POREM-R3-4: the add-member route refuses a user JWT and a PAT (service token only)', async () => {
      // Controller level: the route is the Ops-Center contract surface. A
      // user-shaped bearer (Keycloak issuer, user audience) and a personal
      // access token are not service tokens; both answer 401 and nothing is
      // written, so a removed person cannot reinstate themselves with their
      // own credentials.
      const id = await provision({ ...contractBody, owner: {} });
      const dana = addDana();
      const pat = await pats.create(dana, { name: 'Dana laptop', workspaceId: id });
      const base = `/api/v1/provisioning/workspaces/${id}/members/${DANA_SUBJECT}`;
      const body = { eventAt: new Date().toISOString() };

      const userJwt = sign(
        { issuer: 'https://auth.fictional.example/realms/master', audience: 'account' },
        { sub: DANA_SUBJECT },
      );
      const asUser = await request(server()).post(base).set(auth(userJwt)).send(body);
      expect(asUser.status).toBe(401);

      const asPat = await request(server())
        .post(base)
        .set('Authorization', `Bearer ${pat.plaintext}`)
        .send(body);
      expect(asPat.status).toBe(401);

      expect(danaRow(id)).toBeUndefined();
      expect(db.members).toHaveLength(0);
    });

    it('POREM-R3-2: the ADD refuses a missing, malformed or far-future eventAt with 400', async () => {
      const id = await provision({ ...contractBody, owner: {} });
      const base = `/api/v1/provisioning/workspaces/${id}/members/${DANA_SUBJECT}`;
      const noBody = await request(server()).post(base).set(auth());
      expect(noBody.status).toBe(400);
      const malformed = await request(server())
        .post(base)
        .set(auth())
        .send({ eventAt: 'yesterday' });
      expect(malformed.status).toBe(400);
      const future = await request(server())
        .post(base)
        .set(auth())
        .send({ eventAt: new Date(Date.now() + 10 * 60_000).toISOString() });
      expect(future.status).toBe(400);
      expect(danaRow(id)).toBeUndefined();
      expect(db.members).toHaveLength(0);
    });

    it('the add-member route creates an OWNER row when none exists and leaves SUSPENDED alone', async () => {
      const id = await provision({ ...contractBody, owner: {} });
      await addMember(id, DANA_SUBJECT).expect(200);
      expect(danaRow(id)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });

      db.members.splice(0, db.members.length);
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: id,
        role: 'MEMBER',
        status: 'SUSPENDED',
      });
      await addMember(id, DANA_SUBJECT).expect(200);
      expect(danaRow(id)).toMatchObject({ role: 'MEMBER', status: 'SUSPENDED' });
    });

    it('the add-member route answers 404 for an unknown workspace', async () => {
      await addMember(OTHER_ORG, DANA_SUBJECT).expect(404);
    });

    it('does not demote any other owner', async () => {
      const id = await provision({ ...contractBody, owner: { subject: 'idp-subject-erin' } });
      await post(contractBody).expect(200);
      expect(db.members.filter((m) => m.workspaceId === id && m.role === 'OWNER')).toHaveLength(2);
    });

    it('refuses a blank, oversized or non-string subject', async () => {
      await post({ ...contractBody, owner: { subject: 'x'.repeat(256) } }).expect(400);
      await post({ ...contractBody, owner: { subject: 42 } }).expect(400);
      expect(db.rows).toHaveLength(0);
      expect(db.members).toHaveLength(0);
      await post({ ...contractBody, owner: { subject: '   ' } }).expect(201);
      expect(db.members).toHaveLength(0);
    });

    it('sets no owner without a valid service token', async () => {
      const id = await provision({ ...contractBody, owner: {} });
      expect(danaRow(id)).toBeUndefined();
      const base = '/api/v1/provisioning/workspaces';
      const bad = [
        () => request(server()).post(base).send(contractBody),
        () =>
          request(server())
            .post(base)
            .set('Authorization', `Bearer ${sign({ issuer: 'someone-else' })}`)
            .send(contractBody),
        () =>
          request(server())
            .post(base)
            .set('Authorization', `Bearer ${sign({ expiresIn: -5 })}`)
            .send(contractBody),
      ];
      for (const call of bad) {
        const response = await call();
        expect(response.status).toBe(401);
      }
      expect(danaRow(id)).toBeUndefined();
      expect(db.members).toHaveLength(0);
      expect(auditRows).toHaveLength(0);
    });
  });

  describe('GET and PATCH by id', () => {
    it('sets and reads back each of the three states', async () => {
      const id = await provision();
      for (const state of ['suspended', 'archived', 'active'] as const) {
        const patched = await request(server())
          .patch(`/api/v1/provisioning/workspaces/${id}`)
          .set(auth())
          .send({ state });
        expect(patched.status).toBe(200);
        expect(patched.body).toMatchObject({ workspace_id: id, status: state });

        const read = await request(server())
          .get(`/api/v1/provisioning/workspaces/${id}`)
          .set(auth());
        expect(read.status).toBe(200);
        expect(read.body).toMatchObject({ workspace_id: id, status: state });
      }
    });

    it('refuses an unknown state and a status field on the by-id PATCH', async () => {
      const id = await provision();
      for (const body of [{ state: 'deleting' }, { status: 'suspended' }, {}]) {
        const response = await request(server())
          .patch(`/api/v1/provisioning/workspaces/${id}`)
          .set(auth())
          .send(body);
        expect(response.status).toBe(400);
      }
      expect(db.rows[0].status).toBe('active');
    });

    it('answers 404 for an unknown workspace and for a workspace with no org', async () => {
      db.rows.push({
        id: OTHER_WORKSPACE,
        orgId: null,
        slug: 'operator',
        displayName: 'Operator',
        status: 'active',
      });
      for (const id of [WORKSPACE, OTHER_WORKSPACE]) {
        const read = await request(server())
          .get(`/api/v1/provisioning/workspaces/${id}`)
          .set(auth());
        expect(read.status).toBe(404);
        const patched = await request(server())
          .patch(`/api/v1/provisioning/workspaces/${id}`)
          .set(auth())
          .send({ state: 'suspended' });
        expect(patched.status).toBe(404);
      }
      expect(db.rows[0].status).toBe('active');
    });

    it('keeps the earlier org_id query and body forms working', async () => {
      await provision();
      const patched = await request(server())
        .patch('/api/v1/provisioning/workspaces')
        .set(auth())
        .send({ org_id: ORG, status: 'suspended' });
      expect(patched.status).toBe(200);
      expect(patched.body.status).toBe('suspended');
      const read = await request(server())
        .get('/api/v1/provisioning/workspaces')
        .query({ org_id: ORG })
        .set(auth());
      expect(read.status).toBe(200);
      expect(read.body.status).toBe('suspended');
    });

    it('refuses a user read and write with workspace_suspended while suspended, and resumes on a PATCH back to active', async () => {
      const id = await provision();
      const dana = addDana();
      // PO-TOK-1: the write probe below needs a write scope on the PAT.
      const pat = await pats.create(dana, {
        name: 'Dana laptop',
        workspaceId: id,
        scopes: ['read:projects', 'write:projects'],
      });
      const readOnly = await pats.create(dana, { name: 'Dana read-only', workspaceId: id });
      await request(server())
        .post(`/api/v1/probe/workspaces/${id}`)
        .set('Authorization', `Bearer ${readOnly.plaintext}`)
        .expect(403);

      const readBefore = await request(server())
        .get(`/api/v1/probe/workspaces/${id}`)
        .set('Authorization', `Bearer ${pat.plaintext}`);
      expect(readBefore.status).toBe(200);
      const writeBefore = await request(server())
        .post(`/api/v1/probe/workspaces/${id}`)
        .set('Authorization', `Bearer ${pat.plaintext}`);
      expect(writeBefore.status).toBe(201);

      await request(server())
        .patch(`/api/v1/provisioning/workspaces/${id}`)
        .set(auth())
        .send({ state: 'suspended' })
        .expect(200);

      const read = await request(server())
        .get(`/api/v1/probe/workspaces/${id}`)
        .set('Authorization', `Bearer ${pat.plaintext}`);
      expect(read.status).toBe(403);
      expect(read.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(read.body.code).toBe('workspace_suspended');
      expect(read.body.workspace_status).toBe('suspended');

      const write = await request(server())
        .post(`/api/v1/probe/workspaces/${id}`)
        .set('Authorization', `Bearer ${pat.plaintext}`);
      expect(write.status).toBe(403);
      expect(write.body.code).toBe('workspace_suspended');

      // Ops-Center can still resume the workspace through the service token.
      await request(server())
        .patch(`/api/v1/provisioning/workspaces/${id}`)
        .set(auth())
        .send({ state: 'active' })
        .expect(200);

      const resumed = await request(server())
        .get(`/api/v1/probe/workspaces/${id}`)
        .set('Authorization', `Bearer ${pat.plaintext}`);
      expect(resumed.status).toBe(200);
    });

    it('answers workspace_archived for an archived workspace and still lets the service token archive/resume it', async () => {
      const id = await provision();
      const dana = addDana();
      const pat = await pats.create(dana, { name: 'Dana laptop', workspaceId: id });

      await request(server())
        .patch(`/api/v1/provisioning/workspaces/${id}`)
        .set(auth())
        .send({ state: 'archived' })
        .expect(200);

      const read = await request(server())
        .get(`/api/v1/probe/workspaces/${id}`)
        .set('Authorization', `Bearer ${pat.plaintext}`);
      expect(read.status).toBe(403);
      expect(read.body.code).toBe('workspace_archived');
    });

    it('leaves the provisioning route answering while the workspace is suspended', async () => {
      const id = await provision();
      await request(server())
        .patch(`/api/v1/provisioning/workspaces/${id}`)
        .set(auth())
        .send({ state: 'suspended' })
        .expect(200);
      const read = await request(server())
        .get(`/api/v1/provisioning/workspaces/${id}`)
        .query({ org_id: ORG })
        .set(auth());
      expect(read.status).toBe(200);
      expect(read.body.status).toBe('suspended');
    });
  });

  describe('service token', () => {
    async function expect401(token: string, detail: RegExp) {
      const response = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth(token))
        .send(contractBody);
      expect(response.status).toBe(401);
      expect(response.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(response.body.detail).toMatch(detail);
    }

    it('accepts the token shape Ops-Center sends', async () => {
      await provision();
    });

    it('rejects the wrong issuer', async () => {
      await expect401(sign({ issuer: 'someone-else' }), /issuer/i);
    });

    it('rejects the wrong audience', async () => {
      await expect401(sign({ audience: 'email-ops' }), /audience/i);
    });

    it('rejects an expired token', async () => {
      const iat = Math.floor(Date.now() / 1000) - 120;
      await expect401(sign({}, { jti: randomUUID(), iat }), /expired/i);
    });

    it('rejects a lifetime over 60 seconds', async () => {
      await expect401(sign({ expiresIn: 61 }), /lifetime/i);
    });

    it('rejects a token with no jti', async () => {
      await expect401(sign({}, {}), /jti/i);
    });

    it('accepts a jti once and rejects the replay', async () => {
      const token = sign();
      await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth(token))
        .send(contractBody)
        .expect(201);
      await expect401(token, /already used/i);
      expect(db.rows).toHaveLength(1);
    });

    it('rejects a missing bearer', async () => {
      const response = await request(server())
        .get(`/api/v1/provisioning/workspaces/${WORKSPACE}`)
        .send();
      expect(response.status).toBe(401);
    });

    it('fails closed with 503 when the jti store is full', async () => {
      const store = app.get(JtiReplayStore);
      const claim = jest.spyOn(store, 'claim').mockReturnValueOnce('full');
      const response = await request(server())
        .post('/api/v1/provisioning/workspaces')
        .set(auth())
        .send(contractBody);
      claim.mockRestore();
      expect(response.status).toBe(503);
      expect(db.rows).toHaveLength(0);
    });
  });

  describe('DELETE member', () => {
    async function setUpDana() {
      const id = await provision({ ...contractBody, owner: { email: 'dana@example.com' } });
      const dana = addDana();
      db.members.push({ userKey: DANA_SUBJECT, workspaceId: id, role: 'MEMBER', status: 'ACTIVE' });
      const here = await pats.create(dana, { name: 'Dana laptop', workspaceId: id });
      const elsewhere = await pats.create(dana, {
        name: 'Dana other workspace',
        workspaceId: OTHER_WORKSPACE,
      });
      return { id, dana, here, elsewhere };
    }

    const remove = (id: string, subject: string) =>
      request(server())
        .delete(`/api/v1/provisioning/workspaces/${id}/members/${encodeURIComponent(subject)}`)
        .set(auth());
    const danaRow = (id: string) =>
      db.members.find((m) => m.userKey === DANA_SUBJECT && m.workspaceId === id);
    const addMember = (id: string, subject: string, eventAt?: string, role?: string) =>
      request(server())
        .post(`/api/v1/provisioning/workspaces/${id}/members/${encodeURIComponent(subject)}`)
        .set(auth())
        .send({ ...(role ? { role } : {}), eventAt: eventAt ?? new Date().toISOString() });

    it('revokes bound and unbound tokens without a membership row when tenancy is off', async () => {
      const { id, dana, here, elsewhere } = await setUpDana();
      const legacy = await pats.create(dana, { name: 'Dana legacy' });
      db.tokens.find((t) => t.id === legacy.id)!.workspaceId = null;
      db.members.splice(0, db.members.length);

      await remove(id, DANA_SUBJECT).expect(204);
      expect(db.tokens.find((t) => t.id === here.id)?.revokedAt).toBeInstanceOf(Date);
      expect(db.tokens.find((t) => t.id === legacy.id)?.revokedAt).toBeInstanceOf(Date);
      expect(db.tokens.find((t) => t.id === elsewhere.id)?.revokedAt).toBeNull();
    });

    it('revokes only the bound token without a membership row when another active membership exists', async () => {
      const { id, dana, here, elsewhere } = await setUpDana();
      const legacy = await pats.create(dana, { name: 'Dana legacy' });
      db.tokens.find((t) => t.id === legacy.id)!.workspaceId = null;
      db.members.splice(0, db.members.length);
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: OTHER_WORKSPACE,
        role: 'MEMBER',
        status: 'ACTIVE',
      });
      env.PROJECT_OPS_TENANCY_ENABLED = 'true';
      process.env.PROJECT_OPS_TENANCY_ENABLED = 'true';

      await remove(id, DANA_SUBJECT).expect(204);
      expect(db.tokens.find((t) => t.id === here.id)?.revokedAt).toBeInstanceOf(Date);
      expect(db.tokens.find((t) => t.id === legacy.id)?.revokedAt).toBeNull();
      expect(db.tokens.find((t) => t.id === elsewhere.id)?.revokedAt).toBeNull();
    });

    it('revokes nothing more on a repeated rowless removal', async () => {
      const { id, dana, here } = await setUpDana();
      const legacy = await pats.create(dana, { name: 'Dana legacy' });
      db.tokens.find((t) => t.id === legacy.id)!.workspaceId = null;
      db.members.splice(0, db.members.length);

      await remove(id, DANA_SUBJECT).expect(204);
      const firstRevocations = db.tokens.map((t) => t.revokedAt?.getTime() ?? null);
      expect(db.tokens.find((t) => t.id === here.id)?.revokedAt).toBeInstanceOf(Date);
      await remove(id, DANA_SUBJECT).expect(204);
      expect(db.tokens.map((t) => t.revokedAt?.getTime() ?? null)).toEqual(firstRevocations);
    });

    it("ends the membership and stops that person's token for the workspace", async () => {
      const { id, here, elsewhere } = await setUpDana();
      const probe = () =>
        request(server())
          .get(`/api/v1/probe/workspaces/${id}`)
          .set('Authorization', `Bearer ${here.plaintext}`);

      expect((await probe()).status).toBe(200);

      const removed = await remove(id, DANA_SUBJECT);
      expect(removed.status).toBe(204);
      expect(removed.text).toBe('');

      expect((await probe()).status).toBe(401);
      // REM-1: the row is a REVOKED tombstone, not a deletion — the removal
      // survives every later sign-in that the org entitlement would re-grant.
      expect(db.members).toHaveLength(1);
      expect(db.members[0]).toMatchObject({
        userKey: DANA_SUBJECT,
        workspaceId: id,
        status: 'REVOKED',
      });
      // A token bound to a different workspace is not this workspace's to revoke.
      expect(db.tokens.find((t) => t.id === elsewhere.id)?.revokedAt).toBeNull();
      // Even with the membership row back to ACTIVE, the revoked token stays dead.
      db.members[0].status = 'ACTIVE';
      expect((await probe()).status).toBe(401);
    });

    it('PO-REMOVE-2B: removal revokes the pending invitation of the removed person', async () => {
      // A link issued before the removal must not be a way back: removing the
      // person revokes their still-pending invitation, so accepting the old
      // token can no longer flip the fresh tombstone to ACTIVE.
      const { id } = await setUpDana();
      db.invitations.push({
        id: 'inv-dana',
        workspaceId: id,
        email: 'dana@example.com',
        status: 'pending',
      });
      db.invitations.push({
        id: 'inv-other',
        workspaceId: OTHER_WORKSPACE,
        email: 'dana@example.com',
        status: 'pending',
      });

      await remove(id, DANA_SUBJECT).expect(204);
      expect(db.invitations.find((i) => i.id === 'inv-dana')?.status).toBe('revoked');
      // Another workspace's invitation is not this workspace's to revoke.
      expect(db.invitations.find((i) => i.id === 'inv-other')?.status).toBe('pending');
    });

    it('also revokes a legacy token bound to no workspace', async () => {
      const { id, dana } = await setUpDana();
      const legacy = await pats.create(dana, { name: 'Dana legacy' });
      const row = db.tokens.find((t) => t.id === legacy.id)!;
      row.workspaceId = null;
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: OTHER_WORKSPACE,
        role: 'MEMBER',
        status: 'ACTIVE',
      });

      await remove(id, DANA_SUBJECT).expect(204);
      expect(row.revokedAt).toBeInstanceOf(Date);
    });

    it('keeps a legacy token when another active membership remains under tenancy', async () => {
      const { id, dana, elsewhere } = await setUpDana();
      const legacy = await pats.create(dana, { name: 'Dana legacy' });
      const row = db.tokens.find((t) => t.id === legacy.id)!;
      row.workspaceId = null;
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: OTHER_WORKSPACE,
        role: 'MEMBER',
        status: 'ACTIVE',
      });
      db.rows.push({
        id: OTHER_WORKSPACE,
        orgId: OTHER_ORG,
        slug: 'other',
        displayName: 'Other',
        status: 'active',
      });
      env.PROJECT_OPS_TENANCY_ENABLED = 'true';
      process.env.PROJECT_OPS_TENANCY_ENABLED = 'true';

      await remove(id, DANA_SUBJECT).expect(204);
      // The removal still keeps the row (revocation logic unchanged).
      expect(row.revokedAt).toBeNull();
      // PO-TOK-2: a token bound to no workspace is refused (401) on every
      // workspace, so it can no longer reach the other membership either.
      for (const ws of [id, OTHER_WORKSPACE]) {
        expect(
          (
            await request(server())
              .get(`/api/v1/probe/workspaces/${ws}`)
              .set('Authorization', `Bearer ${legacy.plaintext}`)
          ).status,
        ).toBe(401);
      }
      expect(db.tokens.find((t) => t.id === elsewhere.id)?.revokedAt).toBeNull();
    });

    it('revokes a legacy token when the removed membership was the last active one', async () => {
      const { id, dana } = await setUpDana();
      const legacy = await pats.create(dana, { name: 'Dana legacy' });
      const row = db.tokens.find((t) => t.id === legacy.id)!;
      row.workspaceId = null;
      env.PROJECT_OPS_TENANCY_ENABLED = 'true';
      process.env.PROJECT_OPS_TENANCY_ENABLED = 'true';
      await remove(id, DANA_SUBJECT).expect(204);
      expect(row.revokedAt).toBeInstanceOf(Date);
    });

    it('POREM-R3-2: a DELETE with a near-future eventAt stamps revokedAt with the event', async () => {
      // The tombstone orders against the DECISION, not the transport: the
      // stamp is the later of the event and the database clock.
      const { id } = await setUpDana();
      const event = new Date(Date.now() + 4_000);
      await request(server())
        .delete(`/api/v1/provisioning/workspaces/${id}/members/${DANA_SUBJECT}`)
        .set(auth())
        .send({ eventAt: event.toISOString() })
        .expect(204);
      const row = db.members.find((m) => m.userKey === DANA_SUBJECT);
      expect(row).toMatchObject({ status: 'REVOKED' });
      expect(row?.revokedAt?.getTime()).toBe(event.getTime());
    });

    it('POREM-R3-2: a DELETE with a far-future eventAt answers 400 and removes nobody', async () => {
      const { id } = await setUpDana();
      const res = await request(server())
        .delete(`/api/v1/provisioning/workspaces/${id}/members/${DANA_SUBJECT}`)
        .set(auth())
        .send({ eventAt: new Date(Date.now() + 10 * 60_000).toISOString() });
      expect(res.status).toBe(400);
      expect(db.members.find((m) => m.userKey === DANA_SUBJECT)).toMatchObject({
        status: 'ACTIVE',
      });
    });

    it('POREM-R5-1: an ADD stamped 4 minutes ahead, a removal with no eventAt, then that ADD delivered: 400, the row stays REVOKED', async () => {
      // The exact sequence of review 2504. An eventAt ahead of the clock would
      // outrank a removal stamped with the clock, so nothing more than 5
      // SECONDS ahead is admitted at all (Ops-Center stamps its database
      // clock; anything further ahead is wrong).
      const { id } = await setUpDana();
      const queuedAdd = new Date(Date.now() + 4 * 60_000).toISOString();
      await remove(id, DANA_SUBJECT).expect(204);
      const delivered = await addMember(id, DANA_SUBJECT, queuedAdd);
      expect(delivered.status).toBe(400);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
      // A retry changes nothing.
      expect((await addMember(id, DANA_SUBJECT, queuedAdd)).status).toBe(400);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
    });

    it('POREM-R5-1: the future bound is 5 seconds on ADD and on DELETE (6 s ahead is 400 and changes nothing, 3 s ahead is taken)', async () => {
      const { id } = await setUpDana();
      const path = `/api/v1/provisioning/workspaces/${id}/members/${DANA_SUBJECT}`;
      const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
      for (const ms of [6_000, 60_000]) {
        const removed = await request(server())
          .delete(path)
          .set(auth())
          .send({ eventAt: ahead(ms) });
        expect(removed.status).toBe(400);
        expect(danaRow(id)).toMatchObject({ status: 'ACTIVE' });
        const added = await addMember(id, 'idp-subject-new', ahead(ms));
        expect(added.status).toBe(400);
        expect(db.members.some((m) => m.userKey === 'idp-subject-new')).toBe(false);
      }
      await addMember(id, 'idp-subject-new', ahead(3_000)).expect(200);
      await request(server())
        .delete(path)
        .set(auth())
        .send({ eventAt: ahead(3_000) })
        .expect(204);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
    });

    it('POREM-R5-6: a DELETE body field this app does not know is ignored and never trusted; a bad eventAt and a non-object body are still 400', async () => {
      const { id } = await setUpDana();
      db.members.push({
        userKey: 'idp-subject-bystander',
        workspaceId: id,
        role: 'MEMBER',
        status: 'ACTIVE',
      });
      const path = `/api/v1/provisioning/workspaces/${id}/members/${DANA_SUBJECT}`;
      const bystander = () => db.members.find((m) => m.userKey === 'idp-subject-bystander');
      // A bad eventAt is refused whatever else rides along, and removes nobody.
      const bad = await request(server())
        .delete(path)
        .set(auth())
        .send({ eventAt: 'yesterday', reason: 'x' });
      expect(bad.status).toBe(400);
      expect(
        (
          await request(server())
            .delete(path)
            .set(auth())
            .send([{ eventAt: 'x' }])
        ).status,
      ).toBe(400);
      expect(danaRow(id)).toMatchObject({ status: 'ACTIVE' });
      // The suite-wide removal map: fields for other apps, and ones that try to
      // name another subject or workspace. Only the path decides who goes.
      const event = new Date(Date.now() - 1_000);
      await request(server())
        .delete(path)
        .set(auth())
        .send({
          eventAt: event.toISOString(),
          email: 'someone@else.example',
          reason: 'seat removed',
          subject: 'idp-subject-bystander',
          userKey: 'idp-subject-bystander',
          workspaceId: OTHER_WORKSPACE,
          org_id: randomUUID(),
        })
        .expect(204);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
      expect(bystander()).toMatchObject({ status: 'ACTIVE' });
      // Unknown fields and no eventAt at all: still a removal.
      danaRow(id)!.status = 'ACTIVE';
      await request(server()).delete(path).set(auth()).send({ reason: 'again' }).expect(204);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
      expect(bystander()).toMatchObject({ status: 'ACTIVE' });
    });

    it('POREM-C5: a stale ADD answers 409 stale_membership_event and changes nothing, every time; an ADD that was taken answers 200 again when the SAME eventAt is retried', async () => {
      const { id } = await setUpDana();
      const before = new Date(Date.now() - 60_000).toISOString();
      await remove(id, DANA_SUBJECT).expect(204);
      const fence = danaRow(id)!.revokedAt!.getTime();
      for (let i = 0; i < 2; i++) {
        const stale = await addMember(id, DANA_SUBJECT, before);
        expect(stale.status).toBe(409);
        expect(stale.body.code).toBe('stale_membership_event');
        expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
        expect(danaRow(id)!.revokedAt!.getTime()).toBe(fence);
      }
      // An event AT the fence is stale too (strictly later is required).
      expect((await addMember(id, DANA_SUBJECT, new Date(fence).toISOString())).status).toBe(409);
      const after = new Date(fence + 1).toISOString();
      await addMember(id, DANA_SUBJECT, after).expect(200);
      expect(danaRow(id)).toMatchObject({ status: 'ACTIVE', role: 'OWNER', revokedAt: null });
      // The same command retried (a lost answer): 200 again, nothing changes.
      await addMember(id, DANA_SUBJECT, after).expect(200);
      await addMember(id, DANA_SUBJECT, after).expect(200);
      expect(danaRow(id)).toMatchObject({ status: 'ACTIVE', role: 'OWNER', revokedAt: null });
    });

    it('POREM-FU-H: an ADD with role VIEWER on a subject with no membership creates an ACTIVE VIEWER row', async () => {
      // The main failure: without the role parameter this route writes OWNER
      // and the row below is OWNER, so the expectation fails on main.
      const { id } = await setUpDana();
      db.members.splice(0, db.members.length);

      await addMember(id, DANA_SUBJECT, undefined, 'VIEWER').expect(200);
      // Dana has no other membership here, so the created row is her default.
      expect(db.members).toEqual([
        {
          userKey: DANA_SUBJECT,
          workspaceId: id,
          role: 'VIEWER',
          status: 'ACTIVE',
          isDefault: true,
        },
      ]);
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0].details).toMatchObject({
        actor: 'ops-center-provisioning',
        from: null,
        to: 'VIEWER',
      });
    });

    it('POREM-FU-H: an ADD with no role creates an ACTIVE OWNER row exactly as before', async () => {
      // Pinned: a body without a role is the pre-FU-H contract.
      const { id } = await setUpDana();
      db.members.splice(0, db.members.length);

      await addMember(id, DANA_SUBJECT).expect(200);
      expect(db.members).toEqual([
        {
          userKey: DANA_SUBJECT,
          workspaceId: id,
          role: 'OWNER',
          status: 'ACTIVE',
          isDefault: true,
        },
      ]);
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0].details).toMatchObject({ to: 'OWNER' });
    });

    it('POREM-FU-H: an ADD with a role outside the enum is refused with 400 and writes nothing', async () => {
      const { id } = await setUpDana();
      db.members.splice(0, db.members.length);
      const auditBefore = auditRows.length;

      const res = await addMember(id, DANA_SUBJECT, undefined, 'SUPERUSER');
      expect(res.status).toBe(400);
      expect(db.members).toHaveLength(0);
      expect(auditRows).toHaveLength(auditBefore);
    });

    it('POREM-FU-H: an ADD with role MEMBER on a REVOKED tombstone flips it to ACTIVE MEMBER, audited', async () => {
      const { id } = await setUpDana();
      await remove(id, DANA_SUBJECT).expect(204);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
      const auditBefore = auditRows.length;

      // The removal and re-add can share a millisecond; make the new event
      // unambiguously later than the tombstone's database timestamp.
      await addMember(
        id,
        DANA_SUBJECT,
        new Date(Date.now() + 1_000).toISOString(),
        'MEMBER',
      ).expect(200);
      expect(db.members).toEqual([
        {
          userKey: DANA_SUBJECT,
          workspaceId: id,
          role: 'MEMBER',
          status: 'ACTIVE',
          isDefault: false,
          revokedAt: null,
        },
      ]);
      expect(auditRows).toHaveLength(auditBefore + 1);
      expect(auditRows[auditRows.length - 1].details).toMatchObject({
        actor: 'ops-center-provisioning',
        from: 'REVOKED',
        to: 'MEMBER',
      });
    });

    it('POREM-FU-H: an ADD with role VIEWER on an ACTIVE ADMIN row leaves the row as ADMIN', async () => {
      // Whatever role is sent, a live row is untouched: no silent demotion or
      // promotion through this route.
      const { id } = await setUpDana();
      db.members.splice(0, db.members.length);
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: id,
        role: 'ADMIN',
        status: 'ACTIVE',
        isDefault: false,
      });
      const before = JSON.stringify(db.members);
      const auditBefore = auditRows.length;

      await addMember(id, DANA_SUBJECT, undefined, 'VIEWER').expect(200);
      expect(JSON.stringify(db.members)).toBe(before);
      expect(danaRow(id)).toMatchObject({ role: 'ADMIN', status: 'ACTIVE' });
      expect(auditRows).toHaveLength(auditBefore);
    });

    it('POREM-R4-12: an eventAt with no Z and no offset is refused (400) on ADD and on DELETE and changes nothing', async () => {
      // Both shapes pass IsISO8601 and parse as a past instant, so only the
      // EVENT_AT_PATTERN stands between them and the service.
      const { id } = await setUpDana();
      const path = `/api/v1/provisioning/workspaces/${id}/members/${DANA_SUBJECT}`;
      const dateOnly = new Date().toISOString().slice(0, 10);
      const noOffset = new Date(Date.now() - 3_600_000).toISOString().replace('Z', '');
      for (const eventAt of [dateOnly, noOffset]) {
        const removed = await request(server()).delete(path).set(auth()).send({ eventAt });
        expect(removed.status).toBe(400);
        expect(danaRow(id)).toMatchObject({ status: 'ACTIVE' });
        const added = await addMember(id, 'idp-subject-new', eventAt);
        expect(added.status).toBe(400);
        expect(db.members.some((m) => m.userKey === 'idp-subject-new')).toBe(false);
      }
      // The same instant WITH an offset, and with a Z, is accepted.
      const withOffset = new Date(Date.now() - 3_600_000).toISOString().replace('Z', '+00:00');
      await addMember(id, 'idp-subject-new', withOffset).expect(200);
      await request(server())
        .delete(path)
        .set(auth())
        .send({ eventAt: new Date().toISOString() })
        .expect(204);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
    });

    it('POREM-R4-6: a removal of an unknown subject leaves a stamped REVOKED tombstone', async () => {
      // A DELETE that finds no row is still a removal: it tombstones, so a
      // later replay of an OLDER ADD (which would otherwise find no row and
      // create ACTIVE OWNER) is refused with 409.
      const { id } = await setUpDana();
      const response = await remove(id, 'idp-subject-nobody');
      expect(response.status).toBe(204);
      const tomb = db.members.find(
        (m) => m.userKey === 'idp-subject-nobody' && m.workspaceId === id,
      );
      expect(tomb).toMatchObject({ role: 'GUEST', status: 'REVOKED', isDefault: false });
      expect(tomb?.revokedAt).toBeInstanceOf(Date);
      // A subject with no user row owns no token here, so none is revoked.
      expect(db.tokens.every((t) => t.revokedAt === null)).toBe(true);
    });

    it('POREM-R4-6: a tombstone from a rowless removal refuses a later older ADD', async () => {
      const { id } = await setUpDana();
      await remove(id, 'idp-subject-nobody').expect(204);
      const older = new Date(Date.now() - 60_000).toISOString();
      const res = await addMember(id, 'idp-subject-nobody', older);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('stale_membership_event');
      expect(
        db.members.find((m) => m.userKey === 'idp-subject-nobody' && m.workspaceId === id),
      ).toMatchObject({ status: 'REVOKED' });
    });

    it('answers 404 for an unknown workspace', async () => {
      await setUpDana();
      const response = await remove(OTHER_ORG, DANA_SUBJECT);
      expect(response.status).toBe(404);
      expect(db.members).toHaveLength(1);
      expect(db.tokens.every((t) => t.revokedAt === null)).toBe(true);
    });

    it('POREM-R4-1: REMOVE, ADD decided, REMOVE, delayed ADD -> 409 (the last removal is the fence)', async () => {
      // The rule is "nothing issued before the removal may bring it back", and
      // the LAST removal is the one that counts. A repeat removal of an already
      // REVOKED row MUST move revokedAt forward, or a queued ADD decided
      // between the two removals reinstates the member (measured on PostgreSQL).
      const { id } = await setUpDana();
      const base = Date.now();
      const t1 = new Date(base - 60_000);
      const tMid = new Date(base - 30_000); // an ADD decided between the removals
      const t2 = new Date(base - 10_000);

      fakeNow = t1;
      await remove(id, DANA_SUBJECT).expect(204); // removal #1
      expect(danaRow(id)?.revokedAt?.getTime()).toBe(t1.getTime());

      fakeNow = t2;
      await remove(id, DANA_SUBJECT).expect(204); // removal #2 (repeat) moves the fence
      expect(danaRow(id)?.revokedAt?.getTime()).toBe(t2.getTime());

      // The queued ADD decided at tMid (< t2) is refused and the row stays put.
      const stale = await addMember(id, DANA_SUBJECT, tMid.toISOString());
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('stale_membership_event');
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });

      // The sanctioned way back: an ADD decided after the LAST removal.
      fakeNow = new Date(base); // the database clock has moved on
      await addMember(id, DANA_SUBJECT, new Date(base + 1_000).toISOString()).expect(200);
      expect(danaRow(id)).toMatchObject({ status: 'ACTIVE', revokedAt: null });
    });

    it('POREM-R4-4: a NULL-stamped tombstone is cured by a repeat removal, then a newer ADD works', async () => {
      // An older image can leave REVOKED with revokedAt NULL. A repeat DELETE
      // stamps it (GREATEST ignores NULL), and only then can a newer ADD land.
      const { id } = await setUpDana();
      db.members.splice(0, db.members.length);
      db.members.push({
        userKey: DANA_SUBJECT,
        workspaceId: id,
        role: 'OWNER',
        status: 'REVOKED',
        revokedAt: null,
      });
      const base = Date.now();
      const stamp = new Date(base - 5_000);
      fakeNow = stamp;
      await remove(id, DANA_SUBJECT).expect(204);
      expect(danaRow(id)?.revokedAt?.getTime()).toBe(stamp.getTime());
      // A newer ADD (after the fresh stamp) reinstates.
      fakeNow = new Date(base); // the database clock has moved on
      await addMember(id, DANA_SUBJECT, new Date(base + 1_000).toISOString()).expect(200);
      expect(danaRow(id)).toMatchObject({ status: 'ACTIVE', revokedAt: null });
    });

    it('POREM-R4-1: a repeat removal never lowers a fence stamped ahead (GREATEST)', async () => {
      // A DELETE stamped with a future eventAt sets the fence ahead of the wall
      // clock. A later repeat removal WITHOUT an event must not pull it back
      // (GREATEST keeps the later value), or a queued ADD decided in between
      // would slip through.
      const { id } = await setUpDana();
      const base = Date.now();
      fakeNow = new Date(base);
      await request(server())
        .delete(`/api/v1/provisioning/workspaces/${id}/members/${DANA_SUBJECT}`)
        .set(auth())
        .send({ eventAt: new Date(base + 4_000).toISOString() })
        .expect(204);
      expect(danaRow(id)?.revokedAt?.getTime()).toBe(base + 4_000);

      fakeNow = new Date(base + 1_000); // wall clock still behind the fence
      await remove(id, DANA_SUBJECT).expect(204);
      expect(danaRow(id)?.revokedAt?.getTime()).toBe(base + 4_000);

      // An ADD decided between the clock and the fence is refused.
      const res = await addMember(id, DANA_SUBJECT, new Date(base + 2_000).toISOString());
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('stale_membership_event');
    });

    it('POREM-R4-1: a repeat removal still answers 204 and leaves tokens as they were', async () => {
      const { id } = await setUpDana();
      await remove(id, DANA_SUBJECT).expect(204);
      const after = db.tokens.map((t) => t.revokedAt?.getTime() ?? null);
      fakeNow = new Date(Date.now() + 1_000);
      const again = await remove(id, DANA_SUBJECT);
      expect(again.status).toBe(204);
      expect(db.tokens.map((t) => t.revokedAt?.getTime() ?? null)).toEqual(after);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
    });

    // PO-HOOK-LAST-OWNER-1 (C11): the hook must never be the way a workspace
    // loses its last usable OWNER — 409 with code LAST_ADMIN and nothing
    // written; a second ACTIVE OWNER makes the same call lawful again. Admins
    // are staff, not relief, and losing the last ADMIN is the workspaces
    // surface's business, not this hook's.
    function staffScene(role: string, extra?: { userKey: string; role: string; status: string }) {
      return (async () => {
        const id = await provision({ ...contractBody, owner: {} });
        seatStaff('idp-subject-solo-staff', id, role);
        if (extra) db.members.push({ ...extra, workspaceId: id });
        return id;
      })();
    }

    const expectLastAdminRefusal = async (id: string, target: string) => {
      const membersBefore = JSON.stringify(db.members);
      const auditBefore = auditRows.length;

      const res = await remove(id, target);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ status: 409, title: 'Conflict', code: 'LAST_ADMIN' });
      expect(String(res.body.type)).toContain('example.com');
      expect(JSON.stringify(db.members)).toBe(membersBefore);
      expect(db.tokens.every((t) => t.revokedAt === null)).toBe(true);
      expect(auditRows).toHaveLength(auditBefore);
    };

    it('PO-HOOK-LAST-OWNER-1: removing the sole ACTIVE OWNER answers 409 LAST_ADMIN and writes nothing', async () => {
      await expectLastAdminRefusal(await staffScene('OWNER'), 'idp-subject-solo-staff');
    });

    it('PO-HOOK-LAST-OWNER-1 B2: removing a sole ACTIVE ADMIN is not refused (204)', async () => {
      const id = await staffScene('ADMIN');
      await remove(id, 'idp-subject-solo-staff').expect(204);
      expect(db.members.find((m) => m.userKey === 'idp-subject-solo-staff')).toMatchObject({
        status: 'REVOKED',
      });
    });

    it('PO-HOOK-LAST-OWNER-1: a SUSPENDED admin is no relief — the sole OWNER still answers 409', async () => {
      const id = await staffScene('OWNER', {
        userKey: 'idp-subject-suspended-admin',
        role: 'ADMIN',
        status: 'SUSPENDED',
      });
      await expectLastAdminRefusal(id, 'idp-subject-solo-staff');
    });

    it('PO-HOOK-LAST-OWNER-1: an ADMIN whose user is deactivated is no relief either', async () => {
      const id = await staffScene('OWNER');
      db.users.push({
        id: 'user-dead-admin',
        email: 'dead-admin@example.com',
        keycloakId: 'idp-subject-dead-admin',
        isActive: false,
      } as User);
      db.members.push({
        userKey: 'idp-subject-dead-admin',
        workspaceId: id,
        role: 'ADMIN',
        status: 'ACTIVE',
      });
      await expectLastAdminRefusal(id, 'idp-subject-solo-staff');
    });

    it('PO-HOOK-LAST-OWNER-1: a second ACTIVE OWNER makes the removal lawful again (204)', async () => {
      const id = await staffScene('OWNER');
      seatStaff('idp-subject-co-owner', id, 'OWNER');
      await remove(id, 'idp-subject-solo-staff').expect(204);
      expect(db.members.find((m) => m.userKey === 'idp-subject-solo-staff')).toMatchObject({
        status: 'REVOKED',
      });
    });

    it('PO-HOOK-LAST-OWNER-1 B2: an ACTIVE ADMIN is no relief — the sole OWNER still answers 409', async () => {
      const id = await staffScene('OWNER');
      seatStaff('idp-subject-co-admin', id, 'ADMIN');
      await expectLastAdminRefusal(id, 'idp-subject-solo-staff');
    });

    // B1 (review of head 46682a5): the refusal wrongly caught targets that are
    // not usable staff. A target with NO User row (seated by Ops-Center, never
    // signed in — the POREM-R5-4 shape) or a deactivated user holds the
    // workspace up for nobody: removing them must never be refused.
    function seatUnusableOwnerTarget(userKey: string, workspaceId: string, deactivated: boolean) {
      if (deactivated) {
        db.users.push({
          id: `user-${userKey}`,
          email: `${userKey}@example.com`,
          keycloakId: userKey,
          isActive: false,
        } as User);
      }
      db.members.push({ userKey, workspaceId, role: 'OWNER', status: 'ACTIVE' });
    }

    it('PO-HOOK-LAST-OWNER-1 B1: a DEACTIVATED OWNER target next to a live OWNER is removed (204)', async () => {
      const id = await staffScene('OWNER');
      seatUnusableOwnerTarget('idp-subject-dead-owner', id, true);
      await remove(id, 'idp-subject-dead-owner').expect(204);
      expect(db.members.find((m) => m.userKey === 'idp-subject-dead-owner')).toMatchObject({
        status: 'REVOKED',
      });
    });

    it('PO-HOOK-LAST-OWNER-1 B1: an OWNER target with no User row next to a live OWNER is removed (204)', async () => {
      const id = await staffScene('OWNER');
      seatUnusableOwnerTarget('idp-subject-ghost-owner', id, false);
      await remove(id, 'idp-subject-ghost-owner').expect(204);
      expect(db.members.find((m) => m.userKey === 'idp-subject-ghost-owner')).toMatchObject({
        status: 'REVOKED',
      });
    });

    it('PO-HOOK-LAST-OWNER-1 B1: a sole DEACTIVATED OWNER is removed too (204) — never a relief', async () => {
      const id = await provision({ ...contractBody, owner: {} });
      seatUnusableOwnerTarget('idp-subject-dead-owner', id, true);
      await remove(id, 'idp-subject-dead-owner').expect(204);
      expect(db.members.find((m) => m.userKey === 'idp-subject-dead-owner')).toMatchObject({
        status: 'REVOKED',
      });
    });

    it('PO-HOOK-LAST-OWNER-1: a MEMBER removal next to a sole OWNER is untouched (204)', async () => {
      const { id } = await setUpDana();
      seatStaff('idp-subject-solo-owner', id, 'OWNER');
      await remove(id, DANA_SUBJECT).expect(204);
      expect(danaRow(id)).toMatchObject({ status: 'REVOKED' });
      expect(db.members.find((m) => m.userKey === 'idp-subject-solo-owner')).toMatchObject({
        role: 'OWNER',
        status: 'ACTIVE',
      });
    });
  });
});
