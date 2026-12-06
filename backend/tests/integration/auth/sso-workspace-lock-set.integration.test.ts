import { HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { MembershipStatus, Prisma, PrismaClient, UserRole, WorkspaceRole } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import * as bcrypt from 'bcrypt';
import { AuthService } from '../../../src/auth/auth.service';
import { __resetAccessListCacheForTests } from '../../../src/auth/access-list';
import { MembershipService } from '../../../src/common/workspace/membership.service';
import { withWorkspaceLocks } from '../../../src/common/workspace/workspace-lock-set';
import { PrismaService } from '../../../src/prisma/prisma.service';
import { UsersService } from '../../../src/users/users.service';
import { WorkspaceInvitationsService } from '../../../src/workspaces/workspace-invitations.service';

/**
 * PO-231 closer: every sign-in / bootstrap / re-key / entitlement path takes
 * ONE ordered FOR UPDATE batch over the workspace rows it decides on or
 * writes, decides only from those locked rows, and restarts (never locks a
 * second batch) when it discovers a row it did not plan. Real PostgreSQL, the
 * non-bypass runtime role for the services, a superuser "peer" connection for
 * fixtures and for the concurrent suspend / create / link that each race needs.
 *
 * The concurrency tests do not sleep to create interleavings: the service's
 * transaction client is wrapped so a chosen statement waits on a gate, and a
 * peer's lock wait is observed in pg_stat_activity.
 */

const adminUrl = process.env.INVITATION_ADMIN_DATABASE_URL;
const appUrl = process.env.INVITATION_APP_DATABASE_URL;
const suite = adminUrl && appUrl ? describe : describe.skip;

const DOMAIN = '@po231-lockset.example.com';
const BEARER = 'fictional-entitlement-bearer';

type Gate = {
  name: string;
  match: (op: string, args: unknown[]) => boolean;
  reached: Promise<void>;
  release: () => void;
  hits: number;
};

function gate(name: string, match: (op: string, args: unknown[]) => boolean): Gate {
  let resolveReached!: () => void;
  let resolveRelease!: () => void;
  const reached = new Promise<void>((r) => (resolveReached = r));
  const released = new Promise<void>((r) => (resolveRelease = r));
  const g: Gate & { _wait: () => Promise<void>; _hit: () => void } = {
    name,
    match,
    reached,
    release: () => resolveRelease(),
    hits: 0,
    _wait: () => released,
    _hit: () => resolveReached(),
  };
  return g;
}

async function passGates(gates: Gate[], op: string, args: unknown[]): Promise<void> {
  for (const g of gates as Array<Gate & { _wait: () => Promise<void>; _hit: () => void }>) {
    if (g.hits === 0 && g.match(op, args)) {
      g.hits += 1;
      g._hit();
      await g._wait();
    }
  }
}

function rawText(first: unknown): string {
  if (Array.isArray(first)) return first.join('?');
  if (first && typeof first === 'object' && 'sql' in (first as object)) {
    return String((first as { sql: string }).sql);
  }
  return String(first);
}

/** Wrap a transaction client so the named operations pass through the gates first. */
function wrapTx(tx: Prisma.TransactionClient, gates: Gate[], log: string[]): any {
  return new Proxy(tx as any, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === '$queryRaw' || prop === '$executeRaw') {
        return async (first: unknown, ...values: unknown[]) => {
          const op = `${String(prop)}:${rawText(first)}`;
          log.push(op);
          await passGates(gates, op, values);
          return (value as (...a: unknown[]) => unknown).call(target, first, ...values);
        };
      }
      if (typeof prop === 'string' && !prop.startsWith('$') && value && typeof value === 'object') {
        return new Proxy(value, {
          get(delegate, method) {
            const fn = Reflect.get(delegate, method);
            if (typeof fn !== 'function') return fn;
            return async (...args: unknown[]) => {
              const op = `${prop}.${String(method)}`;
              log.push(op);
              await passGates(gates, op, args);
              return fn.apply(delegate, args);
            };
          },
        });
      }
      return value;
    },
  });
}

/** Planner settings that leave a sequential (heap-order) scan as the only access path. */
const SEQ_SCAN = [
  'SET LOCAL enable_indexscan = off',
  'SET LOCAL enable_indexonlyscan = off',
  'SET LOCAL enable_bitmapscan = off',
];

const isWorkspaceLock = (op: string) =>
  op.startsWith('$queryRaw:') && /FROM\s+workspaces/i.test(op) && /FOR UPDATE/i.test(op);

const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => {
      if (e instanceof HttpException) {
        const body = e.getResponse() as any;
        return `${e.getStatus()} ${body?.code ?? body?.error ?? e.message}`;
      }
      return `error ${(e as any)?.code ?? ''} ${String((e as Error)?.message ?? e).slice(0, 200)}`;
    },
  );

suite('PO-231 one ordered workspace lock set (real PostgreSQL)', () => {
  let admin: PrismaClient;
  let peer: PrismaClient;
  const dbs: PrismaService[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalAccessList = process.env.PROJECT_OPS_ACCESS_LIST;
  const created = { workspaces: [] as string[], users: [] as string[], keys: [] as string[] };

  async function newDb(): Promise<PrismaService> {
    process.env.DATABASE_URL = appUrl!;
    const db = new PrismaService();
    await db.$connect();
    dbs.push(db);
    return db;
  }

  /**
   * A service stack on its own pool, with gates on its transaction client.
   * `seqScan` turns the index scans off for every service transaction, so a
   * lock statement without ORDER BY would lock in PHYSICAL (heap) order.
   */
  async function stack(
    env: Record<string, string> = {},
    gates: Gate[] = [],
    opts: { seqScan?: boolean } = {},
  ) {
    const db = await newDb();
    const log: string[] = [];
    const original = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
    jest.spyOn(db, '$transaction').mockImplementation(((arg: unknown, txOpts?: unknown) => {
      if (typeof arg !== 'function') return original(arg, txOpts);
      return original(async (tx: Prisma.TransactionClient) => {
        if (opts.seqScan) for (const s of SEQ_SCAN) await tx.$executeRawUnsafe(s);
        return (arg as (t: unknown) => Promise<unknown>)(wrapTx(tx, gates, log));
      }, txOpts);
    }) as any);
    const config = new ConfigService({
      PROJECT_OPS_TENANCY_ENABLED: 'true',
      PROJECT_OPS_ENTITLEMENTS_ENABLED: 'false',
      ...env,
    });
    const users = new UsersService(db);
    const membership = new MembershipService(db, config);
    const auth = new AuthService(
      users,
      new JwtService({ secret: 'po231-lockset-spec-only' }),
      config,
      db,
      {} as any,
      membership,
    );
    return { db, auth, membership, log, invitations: new WorkspaceInvitationsService(db) };
  }

  function entitle(
    auth: AuthService,
    orgId: string,
    workspaceRole: WorkspaceRole = WorkspaceRole.MEMBER,
  ): void {
    jest.spyOn(auth as any, 'resolveSsoAccess').mockResolvedValue({
      allowed: true,
      role: UserRole.STAFF,
      workspaceRole,
      reason: 'fixture entitlement',
      orgId,
      displayNameHint: null,
    });
    jest.spyOn(auth as any, 'freshWorkspaceRole').mockResolvedValue(workspaceRole);
  }

  const ENTITLED = {
    PROJECT_OPS_ENTITLEMENTS_ENABLED: 'true',
    UC_ENTITLEMENTS_URL: 'https://entitlements.invalid',
  };

  async function workspace(
    status = 'active',
    opts: { id?: string; slug?: string; displayName?: string } = {},
  ) {
    const id = opts.id ?? randomUUID();
    created.workspaces.push(id);
    return admin.workspace.create({
      data: {
        id,
        slug: opts.slug ?? `po231-${id.slice(0, 13)}`,
        displayName: opts.displayName ?? `PO-231 ${id.slice(0, 8)}`,
        status,
      },
    });
  }

  /** Two fresh workspace ids in ascending lock order. */
  function orderedIds(): [string, string] {
    const a = randomUUID();
    const b = randomUUID();
    return a < b ? [a, b] : [b, a];
  }

  async function localUser(name: string, keycloakId: string | null = null) {
    const email = `${name}-${randomUUID().slice(0, 8)}${DOMAIN}`;
    const user = await admin.user.create({
      data: {
        email,
        username: email,
        firstName: 'Fixture',
        lastName: name,
        role: UserRole.STAFF,
        keycloakId,
      },
    });
    created.users.push(user.id);
    created.keys.push(user.id);
    if (keycloakId) created.keys.push(keycloakId);
    return user;
  }

  async function member(
    userKey: string,
    workspaceId: string,
    opts: Partial<{
      isDefault: boolean;
      status: MembershipStatus;
      role: WorkspaceRole;
      createdAt: Date;
      revokedAt: Date | null;
    }> = {},
  ) {
    created.keys.push(userKey);
    return admin.membership.create({
      data: {
        userKey,
        workspaceId,
        role: opts.role ?? WorkspaceRole.MEMBER,
        status: opts.status ?? MembershipStatus.ACTIVE,
        isDefault: opts.isDefault ?? false,
        createdAt: opts.createdAt,
        revokedAt: opts.revokedAt,
      },
    });
  }

  function sub(name: string): string {
    const s = `po231-${name}-${randomUUID()}`;
    created.keys.push(s);
    return s;
  }

  function email(name: string): string {
    return `${name}-${randomUUID().slice(0, 8)}${DOMAIN}`;
  }

  async function userBySub(keycloakId: string) {
    const u = await admin.user.findUnique({ where: { keycloakId } });
    if (u) created.users.push(u.id);
    return u;
  }

  async function membershipsOf(userKey: string) {
    return admin.membership.findMany({ where: { userKey }, orderBy: { workspaceId: 'asc' } });
  }

  /** Resolves once at least `n` backends of this database wait on a lock. */
  async function lockWaiters(n = 1, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const rows = await admin.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (rows[0].n >= n) return;
      if (Date.now() > deadline) throw new Error(`expected ${n} lock waiter(s), saw ${rows[0].n}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** The order a sequential scan returns these workspace rows in (heap order). */
  async function heapOrder(ids: string[]): Promise<string[]> {
    return admin.$transaction(async (atx) => {
      for (const s of SEQ_SCAN) await atx.$executeRawUnsafe(s);
      const rows = await atx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM workspaces WHERE id = ANY(${ids}::text[])`;
      return rows.map((r) => r.id);
    });
  }

  /**
   * Make HIGH come before LOW in heap order (the reverse of key order). The
   * rows are inserted HIGH first; a freed slot can still put LOW earlier, so
   * LOW is re-written (a new tuple version) until a scan returns HIGH first.
   */
  async function reverseHeapOrder(lowId: string, highId: string): Promise<void> {
    for (let i = 0; i < 50; i += 1) {
      const order = await heapOrder([lowId, highId]);
      if (order[0] === highId && order[1] === lowId) return;
      await admin.$executeRaw`UPDATE workspaces SET "displayName" = "displayName" WHERE id = ${lowId}`;
    }
    throw new Error('could not place the HIGH workspace row before LOW in heap order');
  }

  function settled<T>(p: Promise<T>): () => boolean {
    let done = false;
    p.then(
      () => (done = true),
      () => (done = true),
    );
    return () => done;
  }

  beforeAll(async () => {
    admin = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    peer = new PrismaClient({ datasources: { db: { url: adminUrl! } } });
    await admin.$connect();
    await peer.$connect();
    const probe = await newDb();
    const roles = await probe.$queryRaw<Array<{ rolbypassrls: boolean; rolsuper: boolean }>>`
      SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(roles[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  beforeEach(() => {
    process.env.PROJECT_OPS_ACCESS_LIST = `*${DOMAIN}:STAFF`;
    __resetAccessListCacheForTests();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    while (dbs.length) await dbs.pop()!.$disconnect();
    const users = await admin.user.findMany({
      where: {
        OR: [
          { id: { in: created.users } },
          { keycloakId: { in: created.keys } },
          { email: { endsWith: DOMAIN } },
        ],
      },
      select: { id: true, keycloakId: true },
    });
    const keys = [
      ...created.keys,
      ...users.map((u) => u.id),
      ...users.flatMap((u) => (u.keycloakId ? [u.keycloakId] : [])),
    ];
    await admin.auditLog.deleteMany({ where: { userId: { in: users.map((u) => u.id) } } });
    await admin.membership.deleteMany({ where: { userKey: { in: keys } } });
    await admin.workspaceInvitation.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await admin.user.deleteMany({ where: { id: { in: users.map((u) => u.id) } } });
    await admin.workspace.deleteMany({
      where: { OR: [{ id: { in: created.workspaces } }, { slug: { startsWith: 'org-po231' } }] },
    });
    created.workspaces = [];
    created.users = [];
    created.keys = [];
  });

  afterAll(async () => {
    while (dbs.length) await dbs.pop()!.$disconnect();
    await admin.$disconnect();
    await peer.$disconnect();
    process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalAccessList === undefined) delete process.env.PROJECT_OPS_ACCESS_LIST;
    else process.env.PROJECT_OPS_ACCESS_LIST = originalAccessList;
    __resetAccessListCacheForTests();
  });

  // ---------------------------------------------------------------------------
  // Deterministic refusals (no concurrency): every one must refuse BEFORE any
  // identity, workspace or membership write, so nothing is left behind.
  // ---------------------------------------------------------------------------

  it('3271-1: a suspended NON-default membership workspace refuses the re-key; the row stays under the old key', async () => {
    const boot = await workspace();
    const home = await workspace();
    const frozen = await workspace('suspended');
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const user = await localUser('rekey-frozen');
    await member(user.id, home.id, { isDefault: true });
    await member(user.id, frozen.id);
    const kc = sub('rekey-frozen');

    expect(
      await outcome(s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true })),
    ).toBe('403 workspace_suspended');
    expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBeNull();
    expect((await membershipsOf(user.id)).map((m) => m.workspaceId).sort()).toEqual(
      [home.id, frozen.id].sort(),
    );
    expect(await membershipsOf(kc)).toEqual([]);
  });

  it('3231-1: an entitled org equal to the bootstrap id refuses when the bootstrap row is locked', async () => {
    const boot = await workspace('archived');
    const s = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id });
    entitle(s.auth, boot.id);
    const kc = sub('boot-entitled');
    expect(
      await outcome(
        s.auth.validateKeycloakUser(
          kc,
          { email: email('boot-entitled'), email_verified: true },
          BEARER,
        ),
      ),
    ).toBe('403 workspace_archived');
    expect(await userBySub(kc)).toBeNull();
  });

  it('3231-4 / 3243-5: a locked UUID org and a locked slug org both refuse before any User row exists', async () => {
    const boot = await workspace();
    const uuidOrg = await workspace('suspended');
    const slugOrgName = `PO231 Slug ${randomUUID().slice(0, 6)}`;
    const slug = `org-${slugOrgName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')}`;
    await workspace('suspended', { slug });

    const s = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id });
    entitle(s.auth, uuidOrg.id);
    const kc1 = sub('uuid-locked');
    expect(
      await outcome(
        s.auth.validateKeycloakUser(
          kc1,
          { email: email('uuid-locked'), email_verified: true },
          BEARER,
        ),
      ),
    ).toBe('403 workspace_suspended');
    expect(await userBySub(kc1)).toBeNull();

    entitle(s.auth, slugOrgName);
    const kc2 = sub('slug-locked');
    expect(
      await outcome(
        s.auth.validateKeycloakUser(
          kc2,
          { email: email('slug-locked'), email_verified: true },
          BEARER,
        ),
      ),
    ).toBe('403 workspace_suspended');
    expect(await userBySub(kc2)).toBeNull();
  });

  it('3243-3 / 3264-1b: legacy allowlist first login refuses a locked bootstrap before creating the User', async () => {
    const boot = await workspace('suspended');
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const kc = sub('allowlist-locked');
    expect(
      await outcome(
        s.auth.validateKeycloakUser(kc, { email: email('allow'), email_verified: true }),
      ),
    ).toBe('403 workspace_suspended');
    expect(await userBySub(kc)).toBeNull();
  });

  it('rule 2: an ABSENT bootstrap row is never a membership or entitlement target', async () => {
    const missing = randomUUID();
    // An entitlement naming the absent bootstrap is refused before any write.
    const s = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: missing });
    entitle(s.auth, missing);
    const kc = sub('boot-absent');
    expect(
      await outcome(
        s.auth.validateKeycloakUser(
          kc,
          { email: email('boot-absent'), email_verified: true },
          BEARER,
        ),
      ),
    ).toBe('403 Forbidden');
    expect(await userBySub(kc)).toBeNull();
    // As a session-only fallback it is admitted (the unconfigured default,
    // as at request time), but no membership is ever written into it.
    const plain = await stack({ DEFAULT_WORKSPACE_ID: missing });
    const user = await localUser('boot-absent-seed');
    await outcome(plain.membership.resolveAndAuthorize(user));
    expect(await membershipsOf(user.id)).toEqual([]);
    expect(await admin.membership.count({ where: { workspaceId: missing } })).toBe(0);
  });

  it('3243-3: the request-time bootstrap seed never inserts a membership into a locked bootstrap', async () => {
    const boot = await workspace('suspended');
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const user = await localUser('seed-locked');
    expect(await outcome(s.membership.resolveAndAuthorize(user))).toBe('403 workspace_suspended');
    expect(await membershipsOf(user.id)).toEqual([]);
  });

  it('3264-1a: tenancy OFF with an entitlement refuses on the locked bootstrap before any write', async () => {
    const boot = await workspace('archived');
    const org = await workspace();
    const s = await stack({
      ...ENTITLED,
      PROJECT_OPS_TENANCY_ENABLED: 'false',
      DEFAULT_WORKSPACE_ID: boot.id,
    });
    entitle(s.auth, org.id);
    const kc = sub('tenancy-off');
    expect(
      await outcome(
        s.auth.validateKeycloakUser(
          kc,
          { email: email('tenancy-off'), email_verified: true },
          BEARER,
        ),
      ),
    ).toBe('403 workspace_archived');
    expect(await userBySub(kc)).toBeNull();
    expect(await membershipsOf(kc)).toEqual([]);
  });

  it('3264-1b / 3254-3: invitation-only first login refuses on a locked bootstrap and never grants a membership', async () => {
    const boot = await workspace('suspended');
    const invited = await workspace();
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    process.env.PROJECT_OPS_ACCESS_LIST = 'nobody@elsewhere.invalid:STAFF';
    __resetAccessListCacheForTests();
    const mail = email('invite-only');
    await admin.workspaceInvitation.create({
      data: {
        workspaceId: invited.id,
        email: mail,
        tokenHash: randomUUID(),
        createdByKey: 'po231',
        expiresAt: new Date(Date.now() + 86_400_000),
        role: WorkspaceRole.VIEWER,
      },
    });
    const kc = sub('invite-only');
    expect(
      await outcome(s.auth.validateKeycloakUser(kc, { email: mail, email_verified: true })),
    ).toBe('403 workspace_suspended');
    expect(await userBySub(kc)).toBeNull();

    // Open bootstrap: the User is created, but the invitation grants nothing
    // until it is explicitly accepted (no VIEWER->MEMBER elevation, 3254-3).
    await admin.workspace.update({ where: { id: boot.id }, data: { status: 'active' } });
    expect(
      await outcome(s.auth.validateKeycloakUser(kc, { email: mail, email_verified: true })),
    ).toBe('ok');
    expect(await userBySub(kc)).not.toBeNull();
    expect(await membershipsOf(kc)).toEqual([]);
  });

  it('3254-1: an unverified or missing email never matches an invitation', async () => {
    const boot = await workspace();
    const invited = await workspace();
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    process.env.PROJECT_OPS_ACCESS_LIST = 'nobody@elsewhere.invalid:STAFF';
    __resetAccessListCacheForTests();
    const mail = email('unverified');
    await admin.workspaceInvitation.create({
      data: {
        workspaceId: invited.id,
        email: mail,
        tokenHash: randomUUID(),
        createdByKey: 'po231',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const kc1 = sub('unverified');
    expect(
      await outcome(s.auth.validateKeycloakUser(kc1, { email: mail, email_verified: false })),
    ).toBe('403 no_workspace_access');
    const kc2 = sub('no-email');
    expect(await outcome(s.auth.validateKeycloakUser(kc2, { email_verified: true }))).toBe(
      '403 no_workspace_access',
    );
    expect(await userBySub(kc1)).toBeNull();
    expect(await userBySub(kc2)).toBeNull();
  });

  it('3254-9 / 3254-11: a newer invitation beats an older tombstone, and an archived invitation does not veto a valid one', async () => {
    const boot = await workspace();
    const archived = await workspace('archived');
    const good = await workspace();
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    process.env.PROJECT_OPS_ACCESS_LIST = 'nobody@elsewhere.invalid:STAFF';
    __resetAccessListCacheForTests();
    const mail = email('reinvite');
    const kc = sub('reinvite');
    await member(kc, good.id, {
      status: MembershipStatus.REVOKED,
      revokedAt: new Date(Date.now() - 3_600_000),
    });
    await admin.workspaceInvitation.create({
      data: {
        workspaceId: good.id,
        email: mail,
        tokenHash: randomUUID(),
        createdByKey: 'po231',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    // The NEWEST invitation points at the archived workspace.
    await admin.workspaceInvitation.create({
      data: {
        workspaceId: archived.id,
        email: mail,
        tokenHash: randomUUID(),
        createdByKey: 'po231',
        expiresAt: new Date(Date.now() + 86_400_000),
        createdAt: new Date(Date.now() + 1000),
      },
    });
    expect(
      await outcome(s.auth.validateKeycloakUser(kc, { email: mail, email_verified: true })),
    ).toBe('ok');
    // Still only the tombstone: sign-in never reactivates or grants.
    expect((await membershipsOf(kc)).map((m) => m.status)).toEqual([MembershipStatus.REVOKED]);
  });

  it('3254-8: an existing member with no pending invitation still signs in', async () => {
    const boot = await workspace();
    const home = await workspace();
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    process.env.PROJECT_OPS_ACCESS_LIST = 'nobody@elsewhere.invalid:STAFF';
    __resetAccessListCacheForTests();
    const kc = sub('existing');
    const user = await localUser('existing', kc);
    await member(kc, home.id, { isDefault: true });
    expect(
      await outcome(s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true })),
    ).toBe('ok');
  });

  it('3254-7 / 3259-1: a locked effective default refuses even when bootstrap or the entitlement is open', async () => {
    const boot = await workspace();
    const lockedDefault = await workspace('suspended');
    const org = await workspace();
    const s = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id });
    const kc = sub('locked-default');
    const user = await localUser('locked-default', kc);
    await member(kc, lockedDefault.id, { isDefault: true });

    // Allowlisted, linked user: bootstrap is open, the default is not.
    expect(
      await outcome(s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true })),
    ).toBe('403 workspace_suspended');
    // Entitled to an open org: the session would still resolve to the default.
    entitle(s.auth, org.id);
    expect(
      await outcome(
        s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true }, BEARER),
      ),
    ).toBe('403 workspace_suspended');
    expect((await membershipsOf(kc)).map((m) => m.workspaceId)).toEqual([lockedDefault.id]);
  });

  it('3264-1c: with no default, the OLDEST active membership is the session target', async () => {
    const boot = await workspace();
    const older = await workspace('suspended');
    const newer = await workspace();
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const kc = sub('no-default');
    const user = await localUser('no-default', kc);
    await member(kc, newer.id, { createdAt: new Date('2026-02-01T00:00:00Z') });
    await member(kc, older.id, { createdAt: new Date('2026-01-01T00:00:00Z') });
    expect(
      await outcome(s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true })),
    ).toBe('403 workspace_suspended');
  });

  it('3243-2 / 3254-6: a suspension committed after the identity transaction refuses the session', async () => {
    const boot = await workspace();
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const kc = sub('post-commit');
    const user = await s.auth.validateKeycloakUser(kc, {
      email: email('post-commit'),
      email_verified: true,
    });
    await admin.workspace.update({ where: { id: boot.id }, data: { status: 'suspended' } });
    expect(await outcome(s.auth.generateTokenForUser(user))).toBe('403 workspace_suspended');
  });

  it('3243-2: password login refuses a locked effective workspace', async () => {
    const boot = await workspace();
    const home = await workspace('archived');
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const user = await localUser('password');
    await admin.user.update({
      where: { id: user.id },
      data: { password: await bcrypt.hash('Example-Password-1', 4) },
    });
    await member(user.id, home.id, { isDefault: true });
    expect(
      await outcome(s.auth.login({ email: user.email, password: 'Example-Password-1' } as any)),
    ).toBe('403 workspace_archived');
  });

  it('invite accept refuses a locked workspace and writes no membership', async () => {
    const ws = await workspace('suspended');
    const s = await stack();
    const user = await localUser('accept', sub('accept'));
    const token = randomUUID();
    await admin.workspaceInvitation.create({
      data: {
        workspaceId: ws.id,
        email: user.email,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        createdByKey: 'po231',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    expect(
      await outcome(s.invitations.accept({ ...user, __verifiedEmail: true } as any, token)),
    ).toBe('403 workspace_suspended');
    expect(await membershipsOf(user.keycloakId!)).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Races: two connections, deterministic interleavings.
  // ---------------------------------------------------------------------------

  it('race 1 (3231-2): a suspend that arrives between decide and write waits for the sign-in', async () => {
    const boot = await workspace();
    const org = await workspace();
    const g = gate('before-membership-write', (op) => op === 'membership.upsert');
    const s = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    entitle(s.auth, org.id);
    const kc = sub('race1');
    const signIn = s.auth.validateKeycloakUser(
      kc,
      { email: email('race1'), email_verified: true },
      BEARER,
    );
    const signInOutcome = outcome(signIn);
    await g.reached;

    const suspend = peer.$executeRaw`UPDATE workspaces SET status = 'suspended' WHERE id = ${org.id}`;
    const suspendDone = settled(suspend);
    await lockWaiters(1);
    expect(suspendDone()).toBe(false);
    g.release();
    expect(await signInOutcome).toBe('ok');
    await suspend;
    // Serial order: the membership was granted while active, then suspended.
    expect((await membershipsOf(kc)).map((m) => m.workspaceId)).toEqual([org.id]);
    expect((await admin.workspace.findUnique({ where: { id: org.id } }))!.status).toBe('suspended');
  });

  it('race 1b: a suspend that holds the row first makes the sign-in wait, then refuse with nothing written', async () => {
    const boot = await workspace();
    const org = await workspace();
    const s = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id });
    entitle(s.auth, org.id);
    let holding!: () => void;
    let commit!: () => void;
    const held = new Promise<void>((r) => (holding = r));
    const committed = new Promise<void>((r) => (commit = r));
    const suspender = peer.$transaction(
      async (ptx) => {
        await ptx.$executeRaw`UPDATE workspaces SET status = 'suspended' WHERE id = ${org.id}`;
        holding();
        await committed;
      },
      { timeout: 20_000 },
    );
    await held;
    const kc = sub('race1b');
    const signIn = outcome(
      s.auth.validateKeycloakUser(kc, { email: email('race1b'), email_verified: true }, BEARER),
    );
    await lockWaiters(1);
    commit();
    await suspender;
    expect(await signIn).toBe('403 workspace_suspended');
    expect(await userBySub(kc)).toBeNull();
    expect(await membershipsOf(kc)).toEqual([]);
  });

  it('race 3 (3271-2): absent UUID workspace, created and suspended by a peer before the write, gets no membership', async () => {
    const boot = await workspace();
    const orgId = randomUUID();
    created.workspaces.push(orgId);
    const afterLock = gate('first-write', (op) => op === 'user.create');
    const s = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id }, [afterLock]);
    entitle(s.auth, orgId);
    const kc = sub('race3');
    const signIn = outcome(
      s.auth.validateKeycloakUser(kc, { email: email('race3'), email_verified: true }, BEARER),
    );
    await afterLock.reached;
    // The org row did not exist when the batch was locked. A peer creates it
    // and suspends it while the sign-in is between its lock and its writes.
    await peer.workspace.create({
      data: {
        id: orgId,
        slug: `po231-${orgId.slice(0, 13)}`,
        displayName: 'Peer',
        status: 'active',
      },
    });
    await peer.workspace.update({ where: { id: orgId }, data: { status: 'suspended' } });
    afterLock.release();
    expect(await signIn).toBe('403 workspace_suspended');
    expect(await membershipsOf(kc)).toEqual([]);
    expect(await userBySub(kc)).toBeNull();
  });

  it('race 3b: absent UUID workspace that a peer inserts (uncommitted) and then suspends: the sign-in waits on the key, restarts, refuses', async () => {
    const boot = await workspace();
    const orgId = randomUUID();
    created.workspaces.push(orgId);
    const g = gate('before-create', (op) => op === 'workspace.create');
    const s = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    entitle(s.auth, orgId);
    const kc = sub('race3b');
    const signIn = outcome(
      s.auth.validateKeycloakUser(kc, { email: email('race3b'), email_verified: true }, BEARER),
    );
    await g.reached;
    let inserted!: () => void;
    let commit!: () => void;
    const didInsert = new Promise<void>((r) => (inserted = r));
    const committed = new Promise<void>((r) => (commit = r));
    const creator = peer.$transaction(
      async (ptx) => {
        await ptx.workspace.create({
          data: {
            id: orgId,
            slug: `po231-${orgId.slice(0, 13)}`,
            displayName: 'Peer',
            status: 'active',
          },
        });
        inserted();
        await committed;
        await ptx.workspace.update({ where: { id: orgId }, data: { status: 'suspended' } });
      },
      { timeout: 20_000 },
    );
    await didInsert;
    g.release();
    await lockWaiters(1); // the sign-in's INSERT waits on the peer's uncommitted key
    commit();
    await creator;
    expect(await signIn).toBe('403 workspace_suspended');
    expect(await membershipsOf(kc)).toEqual([]);
    expect(await userBySub(kc)).toBeNull();
  });

  it('3254-5: a membership added after planning is locked on restart; suspended, it refuses the re-key', async () => {
    const boot = await workspace();
    const home = await workspace();
    const late = await workspace();
    const g = gate('at-lock', (op) => isWorkspaceLock(op));
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    const user = await localUser('late-member');
    await member(user.id, home.id, { isDefault: true });
    const kc = sub('late-member');
    const signIn = outcome(
      s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true }),
    );
    await g.reached;
    await member(user.id, late.id);
    await peer.workspace.update({ where: { id: late.id }, data: { status: 'suspended' } });
    g.release();
    expect(await signIn).toBe('403 workspace_suspended');
    expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBeNull();
    expect((await membershipsOf(user.id)).length).toBe(2);
  });

  it('3254-5b: a membership inserted after the pre-write check, before the re-key locks memberships, restarts and refuses', async () => {
    const boot = await workspace();
    const home = await workspace();
    const late = await workspace('suspended');
    // Held just before the re-key's membership FOR UPDATE: the act-time
    // check has already passed, so only the re-key's own hook sees the row.
    const g = gate('before-rekey', (op) => op === 'personalAccessToken.updateMany');
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    const user = await localUser('rekey-late');
    await member(user.id, home.id, { isDefault: true });
    const kc = sub('rekey-late');
    const signIn = outcome(
      s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true }),
    );
    await g.reached;
    await member(user.id, late.id);
    g.release();
    expect(await signIn).toBe('403 workspace_suspended');
    expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBeNull();
    expect((await membershipsOf(user.id)).map((m) => m.workspaceId).sort()).toEqual(
      [home.id, late.id].sort(),
    );
  });

  it('3243-4: two first logins renaming the same placeholder workspace both succeed', async () => {
    const boot = await workspace();
    const org = await workspace('active', { displayName: 'New workspace' });
    const g = gate('hold-first', (op) => op === 'workspace.updateMany');
    const a = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    const b = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id });
    entitle(a.auth, org.id);
    entitle(b.auth, org.id);
    const ka = sub('rename-a');
    const kb = sub('rename-b');
    const first = outcome(
      a.auth.validateKeycloakUser(
        ka,
        { email: email('ra'), email_verified: true, organization: 'Acme A' },
        BEARER,
      ),
    );
    await g.reached;
    const second = outcome(
      b.auth.validateKeycloakUser(
        kb,
        { email: email('rb'), email_verified: true, organization: 'Acme B' },
        BEARER,
      ),
    );
    await lockWaiters(1);
    g.release();
    expect([await first, await second]).toEqual(['ok', 'ok']);
    expect((await admin.workspace.findUnique({ where: { id: org.id } }))!.displayName).toBe(
      'Acme A',
    );
  });

  it('3254-2: two subjects linking the same unbound email: the loser is refused, not handed the winner', async () => {
    const boot = await workspace();
    const home = await workspace();
    const user = await localUser('link-race');
    await member(user.id, home.id, { isDefault: true });
    const g = gate('hold-link', (op) => op === 'personalAccessToken.updateMany');
    const a = await stack({ DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    const b = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const ka = sub('link-a');
    const kb = sub('link-b');
    const first = outcome(
      a.auth.validateKeycloakUser(ka, { email: user.email, email_verified: true }),
    );
    await g.reached;
    const second = b.auth.validateKeycloakUser(kb, { email: user.email, email_verified: true });
    const secondOutcome = second.then(
      () => 'ok',
      (e) => (e instanceof UnauthorizedException ? '401' : `error ${String(e)}`),
    );
    await lockWaiters(1);
    g.release();
    expect(await first).toBe('ok');
    expect(await secondOutcome).toBe('401');
    expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBe(ka);
  });

  it('race 2 (3259-3 / 3264-2): crossing lock sets in opposite caller order complete without a deadlock', async () => {
    const boot = await workspace();
    const [lowId, highId] = orderedIds();
    const low = await workspace('active', { id: lowId });
    const high = await workspace('active', { id: highId });
    // X: default HIGH, entitled to LOW.  Y: default LOW, entitled to HIGH.
    const kx = sub('cross-x');
    const ky = sub('cross-y');
    const ux = await localUser('cross-x', kx);
    const uy = await localUser('cross-y', ky);
    await member(kx, high.id, { isDefault: true });
    await member(ky, low.id, { isDefault: true });
    const gx = gate('hold-x', (op) => op === 'membership.upsert');
    const x = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id }, [gx]);
    const y = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id });
    entitle(x.auth, low.id);
    entitle(y.auth, high.id);
    const rx = outcome(
      x.auth.validateKeycloakUser(kx, { email: ux.email, email_verified: true }, BEARER),
    );
    await gx.reached;
    const ry = outcome(
      y.auth.validateKeycloakUser(ky, { email: uy.email, email_verified: true }, BEARER),
    );
    await lockWaiters(1);
    gx.release();
    expect([await rx, await ry]).toEqual(['ok', 'ok']);
    expect((await membershipsOf(kx)).map((m) => m.workspaceId).sort()).toEqual(
      [lowId, highId].sort(),
    );
    expect((await membershipsOf(ky)).map((m) => m.workspaceId).sort()).toEqual(
      [lowId, highId].sort(),
    );
  });

  it('race 2c (rule 1): with HIGH held elsewhere, a sign-in planning HIGH before LOW already holds LOW while it waits', async () => {
    // The plan names X's default HIGH before its entitled LOW. Locking in
    // plan (caller) order would wait on HIGH holding nothing; the ONE
    // statement in primary-key order takes LOW first, then waits on HIGH.
    //
    // r2 MINOR-1: the rows sit in the REVERSE of key order on the heap (HIGH
    // first) and the service's transactions may only scan sequentially, so
    // a lock statement without `ORDER BY id` would lock HIGH first (heap
    // order), wait there holding nothing, and the NOWAIT probe on LOW below
    // would acquire it. Only the ORDER BY makes LOW held while it waits.
    const boot = await workspace();
    const [lowId, highId] = orderedIds();
    await workspace('active', { id: highId });
    await workspace('active', { id: lowId });
    await reverseHeapOrder(lowId, highId);
    expect(await heapOrder([lowId, highId])).toEqual([highId, lowId]);
    const kx = sub('order-x');
    const ux = await localUser('order-x', kx);
    await member(kx, highId, { isDefault: true });
    const x = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id }, [], { seqScan: true });
    entitle(x.auth, lowId);
    let holding!: () => void;
    let finish!: () => void;
    const held = new Promise<void>((r) => (holding = r));
    const done = new Promise<void>((r) => (finish = r));
    const holder = peer.$transaction(
      async (ptx) => {
        await ptx.$queryRaw`SELECT id FROM workspaces WHERE id = ${highId} FOR UPDATE`;
        holding();
        await done;
      },
      { timeout: 20_000 },
    );
    await held;
    const rx = outcome(
      x.auth.validateKeycloakUser(kx, { email: ux.email, email_verified: true }, BEARER),
    );
    await lockWaiters(1);
    // Its own transaction: the expected lock_not_available aborts only it.
    const probe = await admin
      .$transaction(
        (atx) => atx.$queryRaw`SELECT id FROM workspaces WHERE id = ${lowId} FOR UPDATE NOWAIT`,
      )
      .then(
        () => 'acquired',
        (e: unknown) => (/55P03|could not obtain lock/.test(String(e)) ? 'held' : String(e)),
      );
    finish();
    await holder;
    expect(probe).toBe('held');
    expect(await rx).toBe('ok');
  });

  it('race 2b: two local users re-keying the same two workspaces concurrently both link, no deadlock', async () => {
    const boot = await workspace();
    const [lowId, highId] = orderedIds();
    await workspace('active', { id: lowId });
    await workspace('active', { id: highId });
    const u1 = await localUser('cross-link-1');
    const u2 = await localUser('cross-link-2');
    await member(u1.id, highId, { isDefault: true });
    await member(u1.id, lowId);
    await member(u2.id, lowId, { isDefault: true });
    await member(u2.id, highId);
    const g1 = gate('hold-1', (op) => op === 'membership.update');
    const a = await stack({ DEFAULT_WORKSPACE_ID: boot.id }, [g1]);
    const b = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const k1 = sub('cross-link-1');
    const k2 = sub('cross-link-2');
    const r1 = outcome(a.auth.validateKeycloakUser(k1, { email: u1.email, email_verified: true }));
    await g1.reached;
    const r2 = outcome(b.auth.validateKeycloakUser(k2, { email: u2.email, email_verified: true }));
    await lockWaiters(1);
    g1.release();
    expect([await r1, await r2]).toEqual(['ok', 'ok']);
    expect((await membershipsOf(k1)).length).toBe(2);
    expect((await membershipsOf(k2)).length).toBe(2);
    expect(await membershipsOf(u1.id)).toEqual([]);
    expect(await membershipsOf(u2.id)).toEqual([]);
  });

  it('3271-3: a slug workspace that appears after planning restarts the sign-in instead of locking out of order', async () => {
    const boot = await workspace();
    const [lowId, highId] = orderedIds();
    const orgName = `PO231 Late ${randomUUID().slice(0, 6)}`;
    const slug = `org-${orgName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')}`;
    await workspace('active', { id: highId });
    // X: default HIGH, entitled to a slug org that does not exist yet.
    const kx = sub('late-x');
    const ux = await localUser('late-x', kx);
    await member(kx, highId, { isDefault: true });
    // Y: member of LOW (created below with the org's slug) and HIGH.
    const ky = sub('late-y');
    const uy = await localUser('late-y', ky);
    await member(ky, highId, { isDefault: true });

    const gx = gate('hold-x-after-lock', (op) => op === 'workspace.create');
    const x = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id }, [gx]);
    entitle(x.auth, orgName);
    const rx = outcome(
      x.auth.validateKeycloakUser(kx, { email: ux.email, email_verified: true }, BEARER),
    );
    await gx.reached; // X holds HIGH and is about to create the slug row

    await workspace('active', { id: lowId, slug });
    await member(ky, lowId);
    const y = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id });
    entitle(y.auth, orgName);
    const ry = outcome(
      y.auth.validateKeycloakUser(ky, { email: uy.email, email_verified: true }, BEARER),
    );
    await lockWaiters(1); // Y holds LOW, waits for HIGH
    gx.release();
    expect([await rx, await ry]).toEqual(['ok', 'ok']);
    expect((await membershipsOf(kx)).map((m) => m.workspaceId).sort()).toEqual(
      [lowId, highId].sort(),
    );
    expect(await admin.workspace.count({ where: { slug } })).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // r2 MAJOR: only a membership that grants (ACTIVE) or holds a grant an owner
  // can resume (SUSPENDED) vetoes the re-key. A REVOKED tombstone grants
  // nothing: its workspace stays in the locked batch (the re-key writes the
  // row) but it never refuses the link. Decided from the rows read under the
  // locks, never from the plan read.
  // ---------------------------------------------------------------------------

  async function linkWithTombstone(lifecycle: 'archived' | 'suspended') {
    const boot = await workspace();
    const home = await workspace();
    const closed = await workspace(lifecycle);
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
    const user = await localUser(`tomb-${lifecycle}`);
    await member(user.id, home.id, { isDefault: true });
    const revokedAt = new Date('2026-11-01T12:00:00Z');
    await member(user.id, closed.id, {
      status: MembershipStatus.REVOKED,
      role: WorkspaceRole.ADMIN,
      revokedAt,
    });
    const kc = sub(`tomb-${lifecycle}`);
    const result = await outcome(
      s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true }),
    );
    return { result, user, kc, home, closed, revokedAt };
  }

  it('r2 (a): a REVOKED membership in an ARCHIVED workspace does not block linking into an active one', async () => {
    const { result, user, kc, home } = await linkWithTombstone('archived');
    expect(result).toBe('ok');
    expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBe(kc);
    const home2 = (await membershipsOf(kc)).find((m) => m.workspaceId === home.id);
    expect(home2).toMatchObject({ status: MembershipStatus.ACTIVE, isDefault: true });
  });

  it('r2 (b): a REVOKED membership in a SUSPENDED workspace does not block linking into an active one', async () => {
    const { result, user, kc, home } = await linkWithTombstone('suspended');
    expect(result).toBe('ok');
    expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBe(kc);
    expect((await membershipsOf(kc)).map((m) => m.workspaceId)).toContain(home.id);
  });

  it('r2 (c): an ACTIVE or a SUSPENDED membership in a suspended workspace still vetoes the re-key', async () => {
    for (const status of [MembershipStatus.ACTIVE, MembershipStatus.SUSPENDED]) {
      const boot = await workspace();
      const home = await workspace();
      const frozen = await workspace('suspended');
      const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id });
      const user = await localUser(`veto-${status}`);
      await member(user.id, home.id, { isDefault: true });
      await member(user.id, frozen.id, { status });
      const kc = sub(`veto-${status}`);
      expect(
        await outcome(s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true })),
      ).toBe('403 workspace_suspended');
      expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBeNull();
      expect((await membershipsOf(user.id)).map((m) => m.status).sort()).toEqual(
        [MembershipStatus.ACTIVE, status].sort(),
      );
      expect(await membershipsOf(kc)).toEqual([]);
    }
  });

  it('r2 (d): the tombstone MOVES with the account: still REVOKED, same role and revokedAt, nothing left under the old key', async () => {
    const { result, user, kc, closed, revokedAt } = await linkWithTombstone('archived');
    expect(result).toBe('ok');
    expect(await membershipsOf(user.id)).toEqual([]);
    const tomb = (await membershipsOf(kc)).find((m) => m.workspaceId === closed.id);
    expect(tomb).toMatchObject({
      status: MembershipStatus.REVOKED,
      role: WorkspaceRole.ADMIN,
      revokedAt,
      isDefault: false,
    });
  });

  it('r2 (e): REVOKED when planned, re-activated before the workspace lock: the locked read vetoes', async () => {
    const boot = await workspace();
    const home = await workspace();
    const closed = await workspace('archived');
    const g = gate('at-lock', (op) => isWorkspaceLock(op));
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    const user = await localUser('revive-at-lock');
    await member(user.id, home.id, { isDefault: true });
    await member(user.id, closed.id, {
      status: MembershipStatus.REVOKED,
      revokedAt: new Date(Date.now() - 3_600_000),
    });
    const kc = sub('revive-at-lock');
    const signIn = outcome(
      s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true }),
    );
    await g.reached; // planned with the row REVOKED
    await peer.$executeRaw`UPDATE memberships SET status = 'ACTIVE', "revokedAt" = NULL
      WHERE "userKey" = ${user.id} AND "workspaceId" = ${closed.id}`;
    g.release();
    expect(await signIn).toBe('403 workspace_archived');
    expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBeNull();
    expect((await membershipsOf(user.id)).map((m) => m.status)).toEqual([
      MembershipStatus.ACTIVE,
      MembershipStatus.ACTIVE,
    ]);
    expect(await membershipsOf(kc)).toEqual([]);
  });

  it('r2 (e2): re-activated after the act read, before the re-key locks memberships: the re-key decides from its locked read', async () => {
    const boot = await workspace();
    const home = await workspace();
    const closed = await workspace('archived');
    // Held after the act-time check, just before the re-key's membership
    // FOR UPDATE: only the rows the re-key reads under that lock can veto.
    const g = gate('before-rekey', (op) => op === 'personalAccessToken.updateMany');
    const s = await stack({ DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    const user = await localUser('revive-before-rekey');
    await member(user.id, home.id, { isDefault: true });
    await member(user.id, closed.id, {
      status: MembershipStatus.REVOKED,
      revokedAt: new Date(Date.now() - 3_600_000),
    });
    const kc = sub('revive-before-rekey');
    const signIn = outcome(
      s.auth.validateKeycloakUser(kc, { email: user.email, email_verified: true }),
    );
    // The tombstone must not refuse at the act-time check: the re-key starts.
    await Promise.race([g.reached, signIn]);
    expect(g.hits).toBe(1);
    await peer.$executeRaw`UPDATE memberships SET status = 'ACTIVE', "revokedAt" = NULL
      WHERE "userKey" = ${user.id} AND "workspaceId" = ${closed.id}`;
    g.release();
    expect(await signIn).toBe('403 workspace_archived');
    expect((await admin.user.findUnique({ where: { id: user.id } }))!.keycloakId).toBeNull();
    expect(await membershipsOf(kc)).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // r2 MINOR-3: only the create race restarts. Any other unique violation is
  // a real conflict and surfaces as itself on the first attempt.
  // ---------------------------------------------------------------------------

  it('r2 MINOR-3: an unrelated unique violation inside act surfaces on the first attempt', async () => {
    const db = await newDb();
    const taken = await localUser('p2002-unrelated');
    let attempts = 0;
    const err = await withWorkspaceLocks({
      transaction: (fn) => db.$transaction(fn),
      plan: async () => [],
      act: async (tx) => {
        attempts += 1;
        return tx.user.create({
          data: {
            email: email('p2002-other'),
            username: taken.username,
            firstName: 'Fixture',
            lastName: 'Unrelated',
          },
        });
      },
    }).then(
      () => null,
      (e: any) => e,
    );
    expect(attempts).toBe(1);
    expect(err?.code).toBe('P2002');
    expect(err?.meta).toEqual({ modelName: 'User', target: ['username'] });
  });

  it('r2 MINOR-3: the create races (a workspace key, a membership key) still restart', async () => {
    const db = await newDb();
    const taken = await workspace();
    const holder = sub('p2002-race');
    await member(holder, taken.id);
    let attempts = 0;
    const result = await withWorkspaceLocks({
      transaction: (fn) => db.$transaction(fn),
      plan: async () => [taken.id],
      act: async (tx, locks) => {
        attempts += 1;
        if (attempts === 1) {
          await tx.workspace.create({
            data: { id: randomUUID(), slug: taken.slug, displayName: 'Race', status: 'active' },
          });
        }
        if (attempts === 2) {
          await tx.membership.create({ data: { userKey: holder, workspaceId: taken.id } });
        }
        return locks.state(taken.id);
      },
    });
    expect(attempts).toBe(3);
    expect(result).toBe('open');
  });

  it('r2 MINOR-3: two first logins of one subject race on the User row: the loser restarts and signs in', async () => {
    const boot = await workspace();
    const orgName = `PO231 Twin ${randomUUID().slice(0, 6)}`;
    const g = gate('hold-a', (op) => op === 'workspace.create');
    const a = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id }, [g]);
    const b = await stack({ ...ENTITLED, DEFAULT_WORKSPACE_ID: boot.id });
    entitle(a.auth, orgName);
    entitle(b.auth, orgName);
    const kc = sub('twin');
    const mail = email('twin');
    const ra = outcome(
      a.auth.validateKeycloakUser(kc, { email: mail, email_verified: true }, BEARER),
    );
    await g.reached; // A inserted the User (uncommitted); nothing is locked (new slug org)
    const rb = outcome(
      b.auth.validateKeycloakUser(kc, { email: mail, email_verified: true }, BEARER),
    );
    await lockWaiters(1); // B's User INSERT waits on A's uncommitted unique keys
    g.release();
    expect([await ra, await rb]).toEqual(['ok', 'ok']);
    expect(await admin.user.count({ where: { keycloakId: kc } })).toBe(1);
  });
});
