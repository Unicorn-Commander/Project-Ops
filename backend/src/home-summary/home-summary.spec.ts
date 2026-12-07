import 'reflect-metadata';
import { generateKeyPairSync, createHash } from 'crypto';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import { MembershipStatus, UserRole, WorkspaceRole } from '@prisma/client';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { MembershipService } from '../common/workspace/membership.service';
import { GuestAccessGuard } from '../common/workspace/guest-access.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { PrismaService } from '../prisma/prisma.service';
import { setJwksKeyForUri } from '../test-compat/jwks-rsa';
import { HomeSummaryCallerGuard } from './home-summary-caller.guard';
import { HomeSummaryController } from './home-summary.controller';
import { HomeSummaryService } from './home-summary.service';

// ---------------------------------------------------------------------------
// HOME SUMMARY CONTRACT v1 (Kit, FINISHER-77, 11-21, DESKO-128 (2)).
// GET /api/v1/home-summary — read-only, called ONLY by the ops-center-home
// service client. Tests use the repo's fake JWKS (test-compat/jwks-rsa) with
// REAL signed RS256 tokens; no real Keycloak, no real secret.
// ---------------------------------------------------------------------------

const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const evilKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const REALM_ISSUER = 'https://auth.example.com/realms/uchub';
const REALM_JWKS_URI = `${REALM_ISSUER}/protocol/openid-connect/certs`;
setJwksKeyForUri(
  REALM_JWKS_URI,
  'test-key',
  keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
);

const WS = '22222222-2222-4222-8222-222222222222';
const ORG = '319f5821-c1c4-4047-ae91-901c7fadebd6';
const WS_OTHER = '44444444-4444-4444-8444-444444444444';
const WS_LOCKED = '55555555-5555-4555-8555-555555555555';
const UI = 'https://projectops.example.com';

const DAY = 24 * 60 * 60 * 1000;
const now = () => Date.now();

interface TaskRow {
  id: string;
  workspaceId: string;
  projectId: string;
  title: string;
  status: string;
  dueDate: Date | null;
  completedAt: Date | null;
  assignedToId: string | null;
}

interface ProjectRow {
  id: string;
  workspaceId: string;
  title: string;
  createdById: string | null;
  contactUserId: string | null;
  members: { userKey: string }[];
}

interface UserRow {
  id: string;
  email: string;
  username: string;
  firstName: string;
  lastName: string;
  role: UserRole;
  keycloakId: string | null;
  isActive: boolean;
}

interface MembershipRow {
  userKey: string;
  workspaceId: string;
  role: WorkspaceRole;
  status: MembershipStatus;
}

interface WorkspaceRow {
  id: string;
  orgId: string | null;
  status: string;
}

function dateMatches(value: Date | null, clause: { gte?: Date; lt?: Date }): boolean {
  if (!value) return false;
  if (clause.gte && value < clause.gte) return false;
  if (clause.lt && value >= clause.lt) return false;
  return true;
}

function projectMatches(
  where: Record<string, any>,
  project: ProjectRow | undefined,
  tasks: TaskRow[],
): boolean {
  if (!project) return false;
  if (Object.keys(where).length === 0) return true;
  if (where.workspaceId !== undefined) {
    if (project.workspaceId !== where.workspaceId) return false;
    if (Object.keys(where).length === 1) return true;
  }
  if (where.OR)
    return (where.OR as Record<string, any>[]).some((clause) =>
      projectMatches(clause, project, tasks),
    );
  if (where.members?.some)
    return project.members.some((m) => m.userKey === where.members.some.userKey);
  if (where.createdById !== undefined) return project.createdById === where.createdById;
  if (where.contact?.userId !== undefined) return project.contactUserId === where.contact.userId;
  if (where.assignedToId !== undefined) {
    return tasks.some((t) => t.projectId === project.id && t.assignedToId === where.assignedToId);
  }
  throw new Error(`fake prisma: unsupported project where clause ${JSON.stringify(where)}`);
}

function taskMatches(
  task: TaskRow,
  where: Record<string, any>,
  projects: Map<string, ProjectRow>,
  tasks: TaskRow[],
): boolean {
  if (
    where.AND &&
    !(where.AND as Record<string, any>[]).every((clause) =>
      taskMatches(task, clause, projects, tasks),
    )
  )
    return false;
  for (const key of Object.keys(where)) {
    const clause = where[key];
    if (key === 'workspaceId' && task.workspaceId !== clause) return false;
    if (key === 'assignedToId' && task.assignedToId !== clause) return false;
    if (key === 'status') {
      if (clause?.notIn) {
        if (clause.notIn.includes(task.status)) return false;
      } else if (task.status !== clause) return false;
    }
    if (key === 'dueDate' && !dateMatches(task.dueDate, clause)) return false;
    if (key === 'completedAt' && !dateMatches(task.completedAt, clause)) return false;
    if (key === 'project' && !projectMatches(clause, projects.get(task.projectId), tasks))
      return false;
  }
  return true;
}

/** In-memory Prisma double. Every mutation is tracked so "no write happens" is provable. */
function memoryPrisma() {
  const workspaces: WorkspaceRow[] = [];
  const users: UserRow[] = [];
  const memberships: MembershipRow[] = [];
  const projects: ProjectRow[] = [];
  const tasks: TaskRow[] = [];
  const writes: string[] = [];

  const txClient = {
    task: {
      count: async ({ where }: { where: Record<string, any> }) =>
        tasks.filter((t) => taskMatches(t, where, new Map(projects.map((p) => [p.id, p])), tasks))
          .length,
      findMany: async ({
        where,
        orderBy,
        take,
      }: {
        where: Record<string, any>;
        orderBy?: { dueDate?: { sort?: string; nulls?: string } };
        take?: number;
      }) => {
        let hits = tasks.filter((t) =>
          taskMatches(t, where, new Map(projects.map((p) => [p.id, p])), tasks),
        );
        if (orderBy?.dueDate) {
          const nullsLast = orderBy.dueDate.nulls === 'last';
          hits = [...hits].sort((a, b) => {
            if (!a.dueDate && !b.dueDate) return 0;
            if (!a.dueDate) return nullsLast ? 1 : -1;
            if (!b.dueDate) return nullsLast ? -1 : 1;
            return a.dueDate.getTime() - b.dueDate.getTime();
          });
        }
        if (take !== undefined) hits = hits.slice(0, take);
        return hits.map((t) => ({
          ...t,
          project: { title: projects.find((p) => p.id === t.projectId)?.title ?? null },
        }));
      },
      create: async () => {
        writes.push('task.create');
        throw new Error('home-summary must never write');
      },
      update: async () => {
        writes.push('task.update');
        throw new Error('home-summary must never write');
      },
      delete: async () => {
        writes.push('task.delete');
        throw new Error('home-summary must never write');
      },
    },
  };

  const db = {
    workspaces,
    users,
    memberships,
    projects,
    tasks,
    writes,
    workspace: {
      findMany: async ({ where }: { where: { OR: { id?: string; orgId?: string }[] } }) =>
        workspaces.filter((w) =>
          where.OR.some((c) => (c.id ? w.id === c.id : w.orgId === c.orgId)),
        ),
    },
    user: {
      findMany: async ({ where }: { where: { email: { equals: string; mode?: string } } }) =>
        users.filter((u) =>
          where.email.mode === 'insensitive'
            ? u.email.toLowerCase() === where.email.equals.toLowerCase()
            : u.email === where.email.equals,
        ),
    },
    membership: {
      findUnique: async ({
        where,
      }: {
        where: { userKey_workspaceId: { userKey: string; workspaceId: string } };
      }) =>
        memberships.find(
          (m) =>
            m.userKey === where.userKey_workspaceId.userKey &&
            m.workspaceId === where.userKey_workspaceId.workspaceId,
        ) ?? null,
    },
    withWorkspace: async (
      _ws: string,
      _uid: string | null,
      fn: (tx: unknown) => Promise<unknown>,
    ) => fn(txClient),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(txClient),
  };
  return db;
}

type Db = ReturnType<typeof memoryPrisma>;

function seed(db: Db): void {
  db.workspaces.push(
    { id: WS, orgId: ORG, status: 'active' },
    { id: WS_OTHER, orgId: null, status: 'active' },
    { id: WS_LOCKED, orgId: null, status: 'suspended' },
  );
  db.users.push(
    user('user-owner', 'owner@example.com', UserRole.STAFF, 'kc-owner'),
    user('user-admin', 'admin@example.com', UserRole.STAFF, 'kc-admin'),
    user('user-member', 'member@example.com', UserRole.STAFF, 'kc-member'),
    user('user-viewer', 'viewer@example.com', UserRole.CLIENT, 'kc-viewer'),
    user('user-viewer-none', 'viewernone@example.com', UserRole.CLIENT, 'kc-viewer-none'),
    user('user-carl', 'carl@example.com', UserRole.STAFF, 'kc-carl'),
    user('user-gone', 'gone@example.com', UserRole.STAFF, 'kc-gone', false),
    user('user-nomember', 'nomember@example.com', UserRole.STAFF, 'kc-nomember'),
    user('user-suspended', 'suspended@example.com', UserRole.STAFF, 'kc-suspended'),
    user('user-case1', 'Case@example.com', UserRole.STAFF, 'kc-case1'),
    user('user-case2', 'case@example.com', UserRole.STAFF, 'kc-case2'),
  );
  db.memberships.push(
    {
      userKey: 'kc-owner',
      workspaceId: WS,
      role: WorkspaceRole.OWNER,
      status: MembershipStatus.ACTIVE,
    },
    {
      userKey: 'kc-admin',
      workspaceId: WS,
      role: WorkspaceRole.ADMIN,
      status: MembershipStatus.ACTIVE,
    },
    {
      userKey: 'kc-member',
      workspaceId: WS,
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
    },
    {
      userKey: 'kc-viewer',
      workspaceId: WS,
      role: WorkspaceRole.VIEWER,
      status: MembershipStatus.ACTIVE,
    },
    {
      userKey: 'kc-viewer-none',
      workspaceId: WS,
      role: WorkspaceRole.VIEWER,
      status: MembershipStatus.ACTIVE,
    },
    {
      userKey: 'kc-carl',
      workspaceId: WS,
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
    },
    {
      userKey: 'kc-suspended',
      workspaceId: WS,
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.SUSPENDED,
    },
  );
  db.projects.push(
    {
      id: 'p1',
      workspaceId: WS,
      title: 'Apollo',
      createdById: 'user-carl',
      contactUserId: null,
      members: [],
    },
    {
      id: 'p2',
      workspaceId: WS,
      title: 'Hermes',
      createdById: 'user-carl',
      contactUserId: null,
      members: [{ userKey: 'kc-viewer' }],
    },
  );
  // Member's own open work: 1 due tomorrow, 1 overdue, 1 no due date, 5 more open (cap test),
  // 1 completed today, 1 cancelled.
  db.tasks.push(
    task(
      't-m-due',
      WS,
      'p1',
      'Member due tomorrow',
      'PENDING',
      new Date(now() + DAY),
      null,
      'user-member',
    ),
    task(
      't-m-over',
      WS,
      'p1',
      'Member overdue',
      'IN_PROGRESS',
      new Date(now() - DAY),
      null,
      'user-member',
    ),
    task('t-m-nulldue', WS, 'p1', 'Member no due date', 'PENDING', null, null, 'user-member'),
    task(
      't-m-done',
      WS,
      'p1',
      'Member done today',
      'COMPLETED',
      null,
      new Date(now()),
      'user-member',
    ),
    task(
      't-m-cancel',
      WS,
      'p1',
      'Member cancelled',
      'CANCELLED',
      new Date(now() + DAY),
      null,
      'user-member',
    ),
    ...[1, 2, 3, 4, 5].map((i) =>
      task(
        `t-m-x${i}`,
        WS,
        'p1',
        `Member extra ${i}`,
        'PENDING',
        new Date(now() + (10 + i) * DAY),
        null,
        'user-member',
      ),
    ),
    // Carl's open work (workspace totals only).
    task(
      't-c-open',
      WS,
      'p1',
      'Carl open',
      'PENDING',
      new Date(now() + 2 * DAY),
      null,
      'user-carl',
    ),
    task('t-c-done', WS, 'p1', 'Carl done today', 'COMPLETED', null, new Date(now()), 'user-carl'),
    // Other workspace (must never leak).
    task(
      't-w2',
      WS_OTHER,
      'p1',
      'Other workspace task',
      'PENDING',
      new Date(now() + DAY),
      null,
      'user-member',
    ),
    // Viewer-visible project p2.
    task(
      't-v-p2',
      WS,
      'p2',
      'Viewer project task',
      'PENDING',
      new Date(now() + DAY),
      null,
      'user-carl',
    ),
  );
}

function user(
  id: string,
  email: string,
  role: UserRole,
  keycloakId: string | null,
  isActive = true,
): UserRow {
  return {
    id,
    email,
    username: id,
    firstName: id,
    lastName: 'Example',
    role,
    keycloakId,
    isActive,
  };
}

function task(
  id: string,
  workspaceId: string,
  projectId: string,
  title: string,
  status: string,
  dueDate: Date | null,
  completedAt: Date | null,
  assignedToId: string | null,
): TaskRow {
  return { id, workspaceId, projectId, title, status, dueDate, completedAt, assignedToId };
}

function serviceToken(overrides: Record<string, unknown> = {}, key = keyPair.privateKey): string {
  const iat = Math.floor(now() / 1000);
  return jsonwebtoken.sign(
    {
      sub: 'svc-ops-center-home',
      iss: REALM_ISSUER,
      azp: 'ops-center-home',
      client_id: 'ops-center-home',
      preferred_username: 'service-account-ops-center-home',
      iat,
      exp: iat + 300,
      ...overrides,
    },
    key,
    { algorithm: 'RS256', keyid: 'test-key' },
  );
}

function personToken(): string {
  const iat = Math.floor(now() / 1000);
  return jsonwebtoken.sign(
    {
      sub: 'kc-member',
      iss: REALM_ISSUER,
      azp: 'project-ops',
      aud: 'account',
      preferred_username: 'member',
      sid: 'session-abc',
      session_state: 'state-abc',
      iat,
      exp: iat + 300,
    },
    keyPair.privateKey,
    { algorithm: 'RS256', keyid: 'test-key' },
  );
}

describe('GET /api/v1/home-summary (HOME SUMMARY CONTRACT v1)', () => {
  const env: Record<string, string> = {};
  const config = {
    get: (key: string, fallback?: unknown) => env[key] ?? fallback,
  } as unknown as ConfigService;
  const db = memoryPrisma();
  const membership = new MembershipService(db as never, config);
  let app: INestApplication;

  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const url = (params: Record<string, string> = { workspace: WS, email: 'member@example.com' }) =>
    request(server()).get('/api/v1/home-summary').query(params);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [HomeSummaryController],
      providers: [
        HomeSummaryCallerGuard,
        HomeSummaryService,
        { provide: PrismaService, useValue: db },
        { provide: MembershipService, useValue: membership },
        { provide: ConfigService, useValue: config },
        // The app's REAL global guard chain, to prove the route is reachable
        // by a service token WITHOUT the user-resolving JwtAuthGuard path.
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: WorkspaceMembershipGuard },
        { provide: APP_GUARD, useClass: GuestAccessGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    db.workspaces.length = 0;
    db.users.length = 0;
    db.memberships.length = 0;
    db.projects.length = 0;
    db.tasks.length = 0;
    db.writes.length = 0;
    seed(db);
    for (const key of Object.keys(env)) delete env[key];
    env.HOME_SUMMARY_ENABLED = 'true';
    env.KEYCLOAK_URL = 'https://auth.example.com';
    env.KEYCLOAK_REALM = 'uchub';
    env.FRONTEND_URL = UI;
  });

  // ------------------------------------------------------------------ flag

  describe('feature flag HOME_SUMMARY_ENABLED (default OFF)', () => {
    it('answers 404 as if the route did not exist, even with a valid service token', async () => {
      env.HOME_SUMMARY_ENABLED = 'false';
      const off = await url().set(auth(serviceToken()));
      expect(off.status).toBe(404);
      delete env.HOME_SUMMARY_ENABLED;
      const unset = await url().set(auth(serviceToken()));
      expect(unset.status).toBe(404);
    });

    it('404 comes BEFORE auth: no token also 404s, not 401', async () => {
      delete env.HOME_SUMMARY_ENABLED;
      const res = await url();
      expect(res.status).toBe(404);
    });
  });

  // ------------------------------------------------------------------ caller

  describe('caller guard (service token only)', () => {
    it('401 caller_not_allowed with no token', async () => {
      const res = await url();
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
    });

    it('401 for a person (user session) token', async () => {
      const res = await url().set(auth(personToken()));
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
    });

    it('401 for a valid service token from another client (azp mismatch)', async () => {
      const res = await url().set(
        auth(
          serviceToken({
            azp: 'other-client',
            client_id: 'other-client',
            preferred_username: 'service-account-other-client',
          }),
        ),
      );
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
    });

    it('401 for a bad signature (signed with a foreign key)', async () => {
      const res = await url().set(auth(serviceToken({}, evilKeyPair.privateKey)));
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
    });

    it('401 for an expired service token', async () => {
      const past = Math.floor(now() / 1000) - 600;
      const res = await url().set(auth(serviceToken({ iat: past, exp: past - 300 })));
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
    });

    it('401 for a human session token minted for the home client (has sid, no client_credentials shape)', async () => {
      const res = await url().set(
        auth(
          serviceToken({
            sid: 'session-xyz',
            session_state: 'state-xyz',
            preferred_username: 'member',
          }),
        ),
      );
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
    });

    it('401 for a service token carrying an act (on-behalf-of) claim, while the plain service token stays 200', async () => {
      const res = await url().set(auth(serviceToken({ act: { sub: 'user-1' } })));
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
      const plain = await url().set(auth(serviceToken()));
      expect(plain.status).toBe(200);
    });

    it('401 for an HS256 token claiming the realm issuer (algorithm confusion)', async () => {
      const token = jsonwebtoken.sign(
        { iss: REALM_ISSUER, azp: 'ops-center-home', client_id: 'ops-center-home' },
        'fictional-local-secret',
        { algorithm: 'HS256' },
      );
      const res = await url().set(auth(token));
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
    });

    it('401 for a token from an untrusted issuer', async () => {
      const res = await url().set(
        auth(serviceToken({ iss: 'https://evil.example.com/realms/uchub' })),
      );
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('caller_not_allowed');
    });

    it('honors HOME_CALLER_CLIENT_ID override', async () => {
      env.HOME_CALLER_CLIENT_ID = 'custom-home-client';
      const wrong = await url().set(auth(serviceToken()));
      expect(wrong.status).toBe(401);
      const right = await url().set(
        auth(
          serviceToken({
            azp: 'custom-home-client',
            client_id: 'custom-home-client',
            preferred_username: 'service-account-custom-home-client',
          }),
        ),
      );
      expect(right.status).toBe(200);
    });
  });

  // ------------------------------------------------------------------ params

  describe('the service token alone never sees data', () => {
    it('400 without email', async () => {
      const res = await url({ workspace: WS }).set(auth(serviceToken()));
      expect(res.status).toBe(400);
    });

    it('400 without workspace', async () => {
      const res = await url({ email: 'member@example.com' }).set(auth(serviceToken()));
      expect(res.status).toBe(400);
    });

    it('400 for an unknown query parameter (fail closed)', async () => {
      const res = await url({ workspace: WS, email: 'member@example.com', role: 'OWNER' }).set(
        auth(serviceToken()),
      );
      expect(res.status).toBe(400);
    });

    it('accepts the informational org and sub params', async () => {
      const res = await url({
        workspace: WS,
        email: 'member@example.com',
        org: ORG,
        sub: 'kc-member',
      }).set(auth(serviceToken()));
      expect(res.status).toBe(200);
    });
  });

  // ------------------------------------------------------------------ person

  describe('person resolution', () => {
    it('200 ok with real counts for a member, contract JSON shape', async () => {
      const res = await url().set(auth(serviceToken()));
      expect(res.status).toBe(200);
      const body = res.body;
      expect(body.state).toBe('ok');
      expect(new Date(body.updatedAt).toISOString()).toBe(body.updatedAt);
      expect(body.metrics).toEqual([
        { label: 'Open tasks assigned to you', value: 8, href: `${UI}/dashboard/my-tasks` },
        { label: 'Due this week', value: 1, href: `${UI}/dashboard/my-tasks` },
        { label: 'Overdue', value: 1, href: `${UI}/dashboard/my-tasks` },
        { label: 'Completed today', value: 1, href: `${UI}/dashboard/my-tasks` },
      ]);
      // 5 open tasks max, by dueDate ascending (most urgent first), nulls last.
      expect(body.items.map((i: { title: string }) => i.title)).toEqual([
        'Member overdue',
        'Member due tomorrow',
        'Member extra 1',
        'Member extra 2',
        'Member extra 3',
      ]);
      const first = body.items[0];
      expect(first.subtitle).toBe('Apollo');
      expect(first.href).toBe(`${UI}/dashboard/tasks/t-m-over`);
      expect(first.at).toBe(db.tasks.find((t) => t.id === 't-m-over')?.dueDate?.toISOString());
      expect(first.kind).toBe('task');
      expect(body.items.length).toBe(5);
    });

    it('BACKLOG is not open work: a backlog task changes no count and takes no item slot', async () => {
      const before = await url().set(auth(serviceToken()));
      expect(before.body.metrics.map((m: { value: number }) => m.value)).toEqual([8, 1, 1, 1]);
      db.tasks.push(
        task(
          't-m-backlog',
          WS,
          'p1',
          'Member backlog',
          'BACKLOG',
          new Date(now() - DAY),
          null,
          'user-member',
        ),
      );
      const after = await url().set(auth(serviceToken()));
      expect(after.body.metrics.map((m: { value: number }) => m.value)).toEqual([8, 1, 1, 1]);
      const titles = after.body.items.map((i: { title: string }) => i.title);
      expect(titles).not.toContain('Member backlog');
    });

    it('items put null dueDate last', async () => {
      // Remove the 5 extras so the null-due task is inside the top 5.
      for (let i = db.tasks.length - 1; i >= 0; i -= 1) {
        if (db.tasks[i].id.startsWith('t-m-x')) db.tasks.splice(i, 1);
      }
      const res = await url().set(auth(serviceToken()));
      const titles = res.body.items.map((i: { title: string }) => i.title);
      expect(titles[titles.length - 1]).toBe('Member no due date');
      expect(res.body.items[res.body.items.length - 1].at).toBeNull();
    });

    it('resolves workspace by the Ops-Center org id too (workspace= is the org UUID)', async () => {
      const res = await url({ workspace: ORG, email: 'member@example.com' }).set(
        auth(serviceToken()),
      );
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('ok');
      expect(res.body.metrics[0].value).toBe(8);
    });

    it('email is trimmed and case-insensitive', async () => {
      const res = await url({ workspace: WS, email: '  MEMBER@Example.com ' }).set(
        auth(serviceToken()),
      );
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('ok');
    });

    it('state empty: member with nothing to show, metrics all zero', async () => {
      db.tasks.length = 0;
      const res = await url().set(auth(serviceToken()));
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('empty');
      expect(res.body.items).toEqual([]);
      expect(res.body.metrics.map((m: { value: number }) => m.value)).toEqual([0, 0, 0, 0]);
    });

    it('not_member for an unknown workspace, with nothing leaked', async () => {
      const res = await url({
        workspace: '00000000-0000-4000-8000-000000000000',
        email: 'member@example.com',
      }).set(auth(serviceToken()));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        state: 'not_member',
        updatedAt: res.body.updatedAt,
        metrics: [],
        items: [],
      });
    });

    it('not_member when the value matches BOTH a workspace id and another workspace orgId', async () => {
      db.workspaces.push(
        { id: 'dual', orgId: null, status: 'active' },
        { id: 'other', orgId: 'dual', status: 'active' },
      );
      const res = await url({ workspace: 'dual', email: 'member@example.com' }).set(
        auth(serviceToken()),
      );
      expect(res.body.state).toBe('not_member');
      expect(res.body.metrics).toEqual([]);
    });

    it('not_member for a suspended workspace', async () => {
      const res = await url({ workspace: WS_LOCKED, email: 'member@example.com' }).set(
        auth(serviceToken()),
      );
      expect(res.body.state).toBe('not_member');
    });

    it('not_member for an unknown email', async () => {
      const res = await url({ workspace: WS, email: 'ghost@example.com' }).set(
        auth(serviceToken()),
      );
      expect(res.body.state).toBe('not_member');
      expect(res.body.items).toEqual([]);
    });

    it('not_member when two users match case-insensitively', async () => {
      const res = await url({ workspace: WS, email: 'case@example.com' }).set(auth(serviceToken()));
      expect(res.body.state).toBe('not_member');
      expect(res.body.metrics).toEqual([]);
    });

    it('not_member for a deactivated user', async () => {
      const res = await url({ workspace: WS, email: 'gone@example.com' }).set(auth(serviceToken()));
      expect(res.body.state).toBe('not_member');
    });

    it('not_member when the user is not a member of the workspace', async () => {
      const res = await url({ workspace: WS, email: 'nomember@example.com' }).set(
        auth(serviceToken()),
      );
      expect(res.body.state).toBe('not_member');
    });

    it('not_member for a SUSPENDED membership', async () => {
      const res = await url({ workspace: WS, email: 'suspended@example.com' }).set(
        auth(serviceToken()),
      );
      expect(res.body.state).toBe('not_member');
    });

    it('not_member for a member of a DIFFERENT workspace only (cross-workspace)', async () => {
      db.memberships.push({
        userKey: 'kc-member',
        workspaceId: WS_OTHER,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
      });
      const res = await url({
        workspace: '00000000-0000-4000-8000-000000000001',
        email: 'member@example.com',
      }).set(auth(serviceToken()));
      expect(res.body.state).toBe('not_member');
    });
  });

  // ------------------------------------------------------------------ roles

  describe('role scope of the numbers (CONTRACT v1.1)', () => {
    const as = (email: string) => url({ workspace: WS, email }).set(auth(serviceToken()));

    it('OWNER sees workspace totals, not just their own', async () => {
      const res = await as('owner@example.com');
      expect(res.body.state).toBe('ok');
      // All open tasks in WS: member 8 + carl 1 + viewer-project 1 = 10.
      expect(res.body.metrics[0]).toEqual({
        label: 'Open tasks assigned to you',
        value: 10,
        href: `${UI}/dashboard/kanban`,
      });
      expect(res.body.metrics[3].value).toBe(2); // completed today: member + carl
    });

    it('ADMIN sees workspace totals', async () => {
      const res = await as('admin@example.com');
      expect(res.body.metrics[0].value).toBe(10);
    });

    it('MEMBER sees only their own numbers', async () => {
      const res = await as('member@example.com');
      expect(res.body.metrics[0].value).toBe(8);
      // Carl's task is not in the member's items.
      const titles = res.body.items.map((i: { title: string }) => i.title);
      expect(titles).not.toContain('Carl open');
    });

    it('VIEWER (portal client, no visible projects) gets nothing the app hides from viewers', async () => {
      const res = await as('viewernone@example.com');
      expect(res.body.state).toBe('empty');
      expect(res.body.metrics.map((m: { value: number }) => m.value)).toEqual([0, 0, 0, 0]);
      expect(res.body.items).toEqual([]);
    });

    it('VIEWER sees tasks on projects the app already lets them read', async () => {
      // kc-viewer has a project_members row on p2.
      const res = await as('viewer@example.com');
      // p2 has one open task (t-v-p2). The zero-state test above asserts the
      // general case; here the fence must let exactly p2 through.
      expect(res.body.metrics[0].value).toBe(1);
      expect(res.body.items.map((i: { title: string }) => i.title)).toEqual([
        'Viewer project task',
      ]);
    });
  });

  // ------------------------------------------------------------------ writes

  describe('read only', () => {
    it('changes no rows: users, memberships, workspaces, tasks counts unchanged and no write attempted', async () => {
      const before = {
        users: db.users.length,
        memberships: db.memberships.length,
        workspaces: db.workspaces.length,
        tasks: db.tasks.length,
      };
      const ok = await url().set(auth(serviceToken()));
      expect(ok.status).toBe(200);
      await url({ workspace: WS, email: 'ghost@example.com' }).set(auth(serviceToken()));
      expect(db.users).toHaveLength(before.users);
      expect(db.memberships).toHaveLength(before.memberships);
      expect(db.workspaces).toHaveLength(before.workspaces);
      expect(db.tasks).toHaveLength(before.tasks);
      expect(db.writes).toEqual([]);
    });
  });

  // ------------------------------------------------------------------ audit

  describe('audit line', () => {
    it('logs one INFO line with azp, workspace, sha256(email)[:12], state, ms — never the token or raw email', async () => {
      const spy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
      const token = serviceToken();
      try {
        const res = await url({ workspace: WS, email: 'member@example.com' }).set(auth(token));
        expect(res.status).toBe(200);
        const line = spy.mock.calls
          .map((c) => c.map(String).join(' '))
          .find((l) => l.includes('home-summary'));
        expect(line).toBeDefined();
        expect(line).toContain('ops-center-home');
        expect(line).toContain(WS);
        expect(line).toContain(
          createHash('sha256').update('member@example.com').digest('hex').slice(0, 12),
        );
        expect(line).toContain('state=ok');
        expect(line).toMatch(/ms=\d+/);
        expect(line).not.toContain('member@example.com');
        expect(line).not.toContain(token.slice(0, 20));
      } finally {
        spy.mockRestore();
      }
    });
  });
});
