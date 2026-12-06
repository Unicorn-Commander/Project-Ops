import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  AuditAction,
  MembershipStatus,
  ProjectRole,
  User,
  UserRole,
  WorkspaceRole,
} from '@prisma/client';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { MembershipService } from '../common/workspace/membership.service';
import { withWorkspaceLockDouble } from '../test-compat/workspace-lock-double';

/**
 * SSO link re-keys the user's memberships.
 *
 * A local (never-linked) account holds its memberships under the local user
 * id: `MembershipService.membershipKey(user) = keycloakId ?? id`. The first
 * SSO sign-in with a verified email LINKS the row to the IdP subject, so the
 * key becomes the keycloakId. Before this fix the link left every row keyed
 * by the old id behind: the person silently lost every workspace, and the
 * shared-identity check (`otherWorkspacesOf`) stopped seeing those rows.
 *
 * Pinned here: the link moves every row keyed by the old id to the new key
 * inside the SAME transaction; a conflicting sub-keyed row is merged in the
 * RESTRICTIVE direction (an operator's REVOKED / SUSPENDED row is never
 * undone, a role is never raised); a failure in the re-key leaves the user
 * unlinked.
 */

const OP = 'ws-operator';
const A = 'ws-a';
const B = 'ws-b';
const ISSUER = 'https://sso.example.com/realms/example';
const SECRET = 'rekey-spec-only';
const SUB = 'idp-subject-of-pat';

type Row = User & { tokenVersion: number; localLoginAllowed: boolean };
type MRow = {
  userKey: string;
  workspaceId: string;
  role: WorkspaceRole;
  status: MembershipStatus;
  isDefault: boolean;
  createdAt: Date;
};
type PmRow = {
  projectId: string;
  userKey: string;
  workspaceId: string;
  role: ProjectRole;
  addedByKey: string;
};
type InvRow = {
  id: string;
  workspaceId: string;
  createdByKey: string;
  acceptedByKey: string | null;
};
type EvRow = { id: string; workspaceId: string; actorKey: string };
type PatRow = { id: string; userId: string; revokedAt: Date | null };

interface Store {
  users: Row[];
  memberships: MRow[];
  projectMembers: PmRow[];
  invitations: InvRow[];
  agentEvents: EvRow[];
  auditLogs: any[];
  pats: PatRow[];
}

/** One Prisma `where` condition: equality, `{ not }`, `{ in }`, `{ equals }`. */
function cond(value: any, c: any): boolean {
  if (c === undefined) return true;
  if (c !== null && typeof c === 'object') {
    if ('not' in c) return value !== c.not;
    if ('in' in c) return c.in.includes(value);
    if ('equals' in c) return String(value).toLowerCase() === String(c.equals).toLowerCase();
  }
  return value === c;
}
const matches = (row: any, where: any) =>
  Object.entries(where ?? {}).every(([k, c]) => cond(row[k], c));

/**
 * Minimal in-memory Prisma. Three things matter beyond query shapes:
 *  - `$transaction` snapshots every table and RESTORES it when the callback
 *    throws, so a rollback is observable.
 *  - The RLS-fenced tables (project_members, agent_events, audit_logs) only
 *    see/accept rows whose workspaceId equals the GUC set through
 *    `$executeRaw SELECT set_config('app.current_workspace', …)`, exactly as
 *    the `workspace_isolation` policy behaves under the runtime role.
 *  - memberships, workspace_invitations, users and PATs are control-plane
 *    tables (no RLS) and are visible without a GUC.
 */
function fakePrisma(s: Store) {
  let guc: string | null = null;
  const gucLog: string[] = [];
  const rawLog: string[] = [];
  const fenced = (row: { workspaceId: string }) => row.workspaceId === guc;
  const byUser = (where: any) => s.users.find((u) => matches(u, where)) ?? null;
  const mKey = (where: any) => where.userKey_workspaceId ?? where;
  const pmKey = (where: any) => where.projectId_userKey ?? where;

  const prisma: any = {
    user: {
      findUnique: jest.fn(async ({ where }: any) => byUser(where)),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => byUser(where)!),
      findFirst: jest.fn(async ({ where }: any) => byUser(where)),
      findMany: jest.fn(async ({ where }: any) => s.users.filter((u) => matches(u, where))),
      update: jest.fn(async ({ where, data }: any) => Object.assign(byUser(where)!, data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = s.users.filter((u) => matches(u, where));
        for (const u of rows) {
          for (const [k, v] of Object.entries<any>(data)) {
            (u as any)[k] = v && typeof v === 'object' && 'increment' in v ? u.tokenVersion + 1 : v;
          }
        }
        return { count: rows.length };
      }),
    },
    membership: {
      findMany: jest.fn(async ({ where }: any) => s.memberships.filter((m) => matches(m, where))),
      findFirst: jest.fn(
        async ({ where }: any) => s.memberships.find((m) => matches(m, where)) ?? null,
      ),
      findUnique: jest.fn(
        async ({ where }: any) => s.memberships.find((m) => matches(m, mKey(where))) ?? null,
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const row = s.memberships.find((m) => matches(m, mKey(where)));
        if (!row) throw new Error('P2025 membership not found');
        return Object.assign(row, data);
      }),
      delete: jest.fn(async ({ where }: any) => {
        const i = s.memberships.findIndex((m) => matches(m, mKey(where)));
        if (i < 0) throw new Error('P2025 membership not found');
        return s.memberships.splice(i, 1)[0];
      }),
      upsert: jest.fn(async ({ create }: any) => {
        s.memberships.push(create);
        return create;
      }),
    },
    projectMember: {
      findMany: jest.fn(async ({ where }: any) =>
        s.projectMembers.filter((r) => fenced(r) && matches(r, where)),
      ),
      findUnique: jest.fn(
        async ({ where }: any) =>
          s.projectMembers.find((r) => fenced(r) && matches(r, pmKey(where))) ?? null,
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const row = s.projectMembers.find((r) => fenced(r) && matches(r, pmKey(where)));
        if (!row) throw new Error('P2025 project member not found');
        return Object.assign(row, data);
      }),
      delete: jest.fn(async ({ where }: any) => {
        const i = s.projectMembers.findIndex((r) => fenced(r) && matches(r, pmKey(where)));
        if (i < 0) throw new Error('P2025 project member not found');
        return s.projectMembers.splice(i, 1)[0];
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = s.projectMembers.filter((r) => fenced(r) && matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    workspaceInvitation: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = s.invitations.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    agentEvent: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = s.agentEvents.filter((r) => fenced(r) && matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    auditLog: {
      create: jest.fn(async ({ data }: any) => {
        // WITH CHECK ("workspaceId" = current_workspace_id())
        if (!data.workspaceId || data.workspaceId !== guc) {
          throw new Error('new row violates row-level security policy for table "audit_logs"');
        }
        s.auditLogs.push(data);
        return data;
      }),
    },
    personalAccessToken: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = s.pats.filter((p) => p.userId === where.userId && p.revokedAt === null);
        rows.forEach((p) => Object.assign(p, data));
        return { count: rows.length };
      }),
    },
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?');
      if (sql.includes("set_config('app.current_workspace'")) {
        guc = values[0] ? String(values[0]) : null;
        gucLog.push(`ws=${guc ?? ''}`);
      } else if (sql.includes("set_config('app.uc_uid'")) {
        gucLog.push(`uid=${values[0] ?? ''}`);
      }
      return 1;
    }),
    // PO-4: the membership lock (both keys). Recorded in order with the reads.
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      rawLog.push(`${strings.join('?').replace(/\s+/g, ' ').trim()}|${values.join(',')}`);
      return [];
    }),
    $transaction: jest.fn(async (fn: any) => {
      const snapshot = JSON.parse(JSON.stringify(s));
      try {
        return await fn(prisma);
      } catch (err) {
        for (const k of Object.keys(s) as (keyof Store)[]) {
          (s[k] as any[]).splice(0, s[k].length, ...revive(snapshot[k]));
        }
        throw err;
      } finally {
        guc = null; // SET LOCAL ends with the transaction
      }
    }),
  };
  return Object.assign(prisma, { gucLog, rawLog, currentGuc: () => guc });
}

/** JSON round-trip turns Dates into strings; bring the ones we assert on back. */
function revive(rows: any[]): any[] {
  return rows.map((r) => {
    for (const k of ['createdAt', 'revokedAt']) {
      if (typeof r[k] === 'string') r[k] = new Date(r[k]);
    }
    return r;
  });
}

const pat = (): Row =>
  ({
    id: 'local-pat',
    email: 'pat@example.com',
    username: 'pat',
    firstName: 'Pat',
    lastName: 'Example',
    role: UserRole.STAFF,
    keycloakId: null,
    isActive: true,
    password: 'bcrypt-hash-placeholder',
    forcePasswordChange: false,
    tokenVersion: 0,
    localLoginAllowed: true,
  }) as Row;

const m = (
  userKey: string,
  workspaceId: string,
  role: WorkspaceRole = WorkspaceRole.MEMBER,
  status: MembershipStatus = MembershipStatus.ACTIVE,
  extra: Partial<MRow> = {},
): MRow => ({
  userKey,
  workspaceId,
  role,
  status,
  isDefault: false,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...extra,
});

function build(seed: Partial<Store> = {}) {
  const store: Store = {
    users: [pat()],
    memberships: [],
    projectMembers: [],
    invitations: [],
    agentEvents: [],
    auditLogs: [],
    pats: [],
    ...seed,
  };
  // PO-231: the fake has no workspace table; every planned workspace is an open row.
  const prisma = withWorkspaceLockDouble(fakePrisma(store));
  const usersService = new UsersService(prisma);
  const config = new ConfigService({
    DEFAULT_WORKSPACE_ID: OP,
    JWT_SECRET: SECRET,
    KEYCLOAK_URL: 'https://sso.example.com',
    KEYCLOAK_REALM: 'example',
    PROJECT_OPS_TENANCY_ENABLED: 'true',
  });
  const membership = new MembershipService(prisma, config);
  const jwt = new JwtService({ secret: SECRET });
  const email = { sendPasswordResetEmail: jest.fn(async () => undefined) };
  const auth = new AuthService(usersService, jwt, config, prisma, email as any, membership);
  jest.spyOn(auth as any, 'resolveSsoAccess').mockResolvedValue({
    allowed: true,
    role: UserRole.STAFF,
    workspaceRole: null,
    reason: 'fictional test access',
    orgId: null,
    displayNameHint: null,
  });
  const signIn = () =>
    auth.validateKeycloakUser(
      SUB,
      { email: 'pat@example.com', email_verified: true },
      undefined,
      ISSUER,
    );
  return { store, prisma, auth, usersService, membership, signIn };
}

const rowsFor = (store: Store, userKey: string, workspaceId?: string) =>
  store.memberships.filter(
    (r) => r.userKey === userKey && (workspaceId === undefined || r.workspaceId === workspaceId),
  );

describe('SSO link re-keys the memberships of a local user', () => {
  it('(1) a local user in ws-A and ws-B keeps both ACTIVE memberships under the keycloakId', async () => {
    const t = build({
      memberships: [
        m('local-pat', A, WorkspaceRole.ADMIN, MembershipStatus.ACTIVE, { isDefault: true }),
        m('local-pat', B),
      ],
    });
    const linked = await t.signIn();
    expect(linked.keycloakId).toBe(SUB);

    expect(rowsFor(t.store, 'local-pat')).toHaveLength(0);
    const moved = rowsFor(t.store, SUB);
    expect(moved.map((r) => [r.workspaceId, r.role, r.status, r.isDefault])).toEqual([
      [A, WorkspaceRole.ADMIN, MembershipStatus.ACTIVE, true],
      [B, WorkspaceRole.MEMBER, MembershipStatus.ACTIVE, false],
    ]);

    const active = await t.membership.listActiveMemberships(linked);
    expect(active.map((r) => r.workspaceId).sort()).toEqual([A, B]);
    // One transaction: the link and the re-key commit or roll back together.
    expect(t.prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('(2) otherWorkspacesOf still sees ws-B from ws-A after the link', async () => {
    const t = build({ memberships: [m('local-pat', A), m('local-pat', B)] });
    const linked = await t.signIn();
    await expect(t.usersService.otherWorkspacesOf(linked, A)).resolves.toEqual([B]);
    await expect(t.usersService.otherWorkspacesOf(linked, B)).resolves.toEqual([A]);
  });

  describe('(3) a sub-keyed row for ws-A already exists: exactly one row survives', () => {
    const cases: [
      string,
      WorkspaceRole,
      MembershipStatus,
      WorkspaceRole,
      MembershipStatus,
      WorkspaceRole,
      MembershipStatus,
    ][] = [
      // label, local row (role, status), sub row (role, status), survivor (role, status)
      //
      // The MOST RESTRICTIVE status wins (REVOKED > SUSPENDED > ACTIVE) and the
      // survivor keeps that row's role too: a link never reinstates access an
      // operator removed, and never raises a role. Only two ACTIVE rows keep
      // the stronger of their two existing roles.
      [
        "(a) sub-keyed REVOKED + local ACTIVE: REVOKED, with the revoked row's role",
        WorkspaceRole.ADMIN,
        MembershipStatus.ACTIVE,
        WorkspaceRole.VIEWER,
        MembershipStatus.REVOKED,
        WorkspaceRole.VIEWER,
        MembershipStatus.REVOKED,
      ],
      [
        'local REVOKED + sub-keyed ACTIVE: REVOKED too, even when the ACTIVE row is OWNER',
        WorkspaceRole.MEMBER,
        MembershipStatus.REVOKED,
        WorkspaceRole.OWNER,
        MembershipStatus.ACTIVE,
        WorkspaceRole.MEMBER,
        MembershipStatus.REVOKED,
      ],
      [
        "(b) sub-keyed SUSPENDED + local ACTIVE: SUSPENDED, with the suspended row's role",
        WorkspaceRole.ADMIN,
        MembershipStatus.ACTIVE,
        WorkspaceRole.MEMBER,
        MembershipStatus.SUSPENDED,
        WorkspaceRole.MEMBER,
        MembershipStatus.SUSPENDED,
      ],
      [
        'local SUSPENDED + sub-keyed ACTIVE: SUSPENDED',
        WorkspaceRole.VIEWER,
        MembershipStatus.SUSPENDED,
        WorkspaceRole.ADMIN,
        MembershipStatus.ACTIVE,
        WorkspaceRole.VIEWER,
        MembershipStatus.SUSPENDED,
      ],
      [
        'REVOKED beats SUSPENDED',
        WorkspaceRole.ADMIN,
        MembershipStatus.SUSPENDED,
        WorkspaceRole.VIEWER,
        MembershipStatus.REVOKED,
        WorkspaceRole.VIEWER,
        MembershipStatus.REVOKED,
      ],
      [
        '(c) both ACTIVE, MEMBER vs ADMIN: ADMIN (unchanged rule)',
        WorkspaceRole.MEMBER,
        MembershipStatus.ACTIVE,
        WorkspaceRole.ADMIN,
        MembershipStatus.ACTIVE,
        WorkspaceRole.ADMIN,
        MembershipStatus.ACTIVE,
      ],
      [
        'both ACTIVE: OWNER is kept only because one row already had it',
        WorkspaceRole.OWNER,
        MembershipStatus.ACTIVE,
        WorkspaceRole.MEMBER,
        MembershipStatus.ACTIVE,
        WorkspaceRole.OWNER,
        MembershipStatus.ACTIVE,
      ],
      [
        'both ACTIVE at the same role: no upgrade',
        WorkspaceRole.ADMIN,
        MembershipStatus.ACTIVE,
        WorkspaceRole.ADMIN,
        MembershipStatus.ACTIVE,
        WorkspaceRole.ADMIN,
        MembershipStatus.ACTIVE,
      ],
      [
        'both SUSPENDED: the row already under the sub stands, no role raise',
        WorkspaceRole.ADMIN,
        MembershipStatus.SUSPENDED,
        WorkspaceRole.MEMBER,
        MembershipStatus.SUSPENDED,
        WorkspaceRole.MEMBER,
        MembershipStatus.SUSPENDED,
      ],
      [
        'both REVOKED: one REVOKED row remains, no role raise',
        WorkspaceRole.OWNER,
        MembershipStatus.REVOKED,
        WorkspaceRole.MEMBER,
        MembershipStatus.REVOKED,
        WorkspaceRole.MEMBER,
        MembershipStatus.REVOKED,
      ],
    ];

    it.each(cases)('%s', async (_label, oldRole, oldStatus, newRole, newStatus, role, status) => {
      const t = build({
        memberships: [
          m('local-pat', A, oldRole, oldStatus, { createdAt: new Date('2025-06-01T00:00:00Z') }),
          m(SUB, A, newRole, newStatus),
          m('local-pat', B),
        ],
      });
      await t.signIn();
      expect(rowsFor(t.store, 'local-pat')).toHaveLength(0);
      expect(rowsFor(t.store, SUB, A)).toHaveLength(1);
      expect(rowsFor(t.store, SUB, A)[0]).toMatchObject({
        role,
        status,
        createdAt: new Date('2025-06-01T00:00:00Z'),
      });
      expect(rowsFor(t.store, SUB, B)).toHaveLength(1);
    });

    it('the moved rows do not add a second default when the sub already has one', async () => {
      const t = build({
        memberships: [
          m('local-pat', A, WorkspaceRole.MEMBER, MembershipStatus.ACTIVE, { isDefault: true }),
          m(SUB, B, WorkspaceRole.MEMBER, MembershipStatus.ACTIVE, { isDefault: true }),
        ],
      });
      await t.signIn();
      expect(
        rowsFor(t.store, SUB)
          .filter((r) => r.isDefault)
          .map((r) => r.workspaceId),
      ).toEqual([B]);
    });
  });

  it('(4) a failure in the re-key rolls the whole link back: the user stays unlinked', async () => {
    const t = build({
      memberships: [m('local-pat', A), m('local-pat', B)],
      pats: [{ id: 'pat-1', userId: 'local-pat', revokedAt: null }],
    });
    t.prisma.membership.update.mockImplementationOnce(async () => {
      throw new Error('forced re-key failure');
    });
    await expect(t.signIn()).rejects.toThrow('forced re-key failure');

    expect(t.store.users[0]).toMatchObject({
      keycloakId: null,
      password: 'bcrypt-hash-placeholder',
      localLoginAllowed: true,
      tokenVersion: 0,
    });
    expect(t.store.pats[0].revokedAt).toBeNull();
    expect(rowsFor(t.store, 'local-pat').map((r) => r.workspaceId)).toEqual([A, B]);
    expect(rowsFor(t.store, SUB)).toHaveLength(0);
    expect(t.store.auditLogs).toHaveLength(0);
  });

  it('project members, attribution keys and agent events follow the key, under each workspace GUC', async () => {
    const t = build({
      memberships: [m('local-pat', A, WorkspaceRole.GUEST), m('local-pat', B)],
      projectMembers: [
        {
          projectId: 'p-a1',
          userKey: 'local-pat',
          workspaceId: A,
          role: ProjectRole.PROJECT_VIEWER,
          addedByKey: 'kc-someone',
        },
        // Conflict in ws-B: the sub-keyed row is weaker; the stronger project role is kept.
        {
          projectId: 'p-b1',
          userKey: 'local-pat',
          workspaceId: B,
          role: ProjectRole.PROJECT_MANAGER,
          addedByKey: 'kc-someone',
        },
        {
          projectId: 'p-b1',
          userKey: SUB,
          workspaceId: B,
          role: ProjectRole.PROJECT_VIEWER,
          addedByKey: 'kc-someone',
        },
        // Rows the local user ADDED keep pointing at the same person.
        {
          projectId: 'p-b2',
          userKey: 'kc-other',
          workspaceId: B,
          role: ProjectRole.PROJECT_VIEWER,
          addedByKey: 'local-pat',
        },
      ],
      invitations: [
        { id: 'inv-1', workspaceId: A, createdByKey: 'local-pat', acceptedByKey: null },
        { id: 'inv-2', workspaceId: B, createdByKey: 'kc-other', acceptedByKey: 'local-pat' },
      ],
      agentEvents: [
        { id: 'ev-1', workspaceId: A, actorKey: 'local-pat' },
        { id: 'ev-2', workspaceId: B, actorKey: 'pat:local-pat' },
      ],
    });
    await t.signIn();

    expect(t.store.projectMembers.filter((r) => r.userKey === 'local-pat')).toHaveLength(0);
    expect(
      t.store.projectMembers.filter((r) => r.userKey === SUB).map((r) => [r.projectId, r.role]),
    ).toEqual([
      ['p-a1', ProjectRole.PROJECT_VIEWER],
      ['p-b1', ProjectRole.PROJECT_MANAGER],
    ]);
    expect(t.store.projectMembers.find((r) => r.projectId === 'p-b2')!.addedByKey).toBe(SUB);
    expect(t.store.invitations.map((r) => [r.createdByKey, r.acceptedByKey])).toEqual([
      [SUB, null],
      ['kc-other', SUB],
    ]);
    // A human actor row follows the key; a PAT-derived key is a different namespace.
    expect(t.store.agentEvents.map((r) => r.actorKey)).toEqual([SUB, 'pat:local-pat']);

    // The fenced tables were touched under each workspace's own GUC, which was
    // cleared before the transaction ended; nothing was written workspace-less.
    expect(t.prisma.gucLog.filter((g) => g.startsWith('ws=')).sort()).toEqual([
      'ws=',
      `ws=${A}`,
      `ws=${B}`,
    ]);
    expect(t.prisma.currentGuc()).toBeNull();
  });

  it('a project collision never raises the role when the merged workspace row is not ACTIVE', async () => {
    const C = 'ws-c';
    const t = build({
      memberships: [
        // ws-B: both ACTIVE, so the stronger project role survives (unchanged).
        m('local-pat', B),
        m(SUB, B),
        // ws-C: an operator REVOKED the sub-keyed row; the moved project row
        // must not widen what that row denies.
        m('local-pat', C, WorkspaceRole.ADMIN, MembershipStatus.ACTIVE),
        m(SUB, C, WorkspaceRole.MEMBER, MembershipStatus.REVOKED),
      ],
      projectMembers: [
        {
          projectId: 'p-b1',
          userKey: 'local-pat',
          workspaceId: B,
          role: ProjectRole.PROJECT_MANAGER,
          addedByKey: 'kc-someone',
        },
        {
          projectId: 'p-b1',
          userKey: SUB,
          workspaceId: B,
          role: ProjectRole.PROJECT_VIEWER,
          addedByKey: 'kc-someone',
        },
        {
          projectId: 'p-c1',
          userKey: 'local-pat',
          workspaceId: C,
          role: ProjectRole.PROJECT_MANAGER,
          addedByKey: 'kc-someone',
        },
        {
          projectId: 'p-c1',
          userKey: SUB,
          workspaceId: C,
          role: ProjectRole.PROJECT_VIEWER,
          addedByKey: 'kc-someone',
        },
      ],
    });
    await t.signIn();

    expect(rowsFor(t.store, SUB, C)[0]).toMatchObject({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.REVOKED,
    });
    expect(t.store.projectMembers.filter((r) => r.userKey === 'local-pat')).toHaveLength(0);
    expect(
      t.store.projectMembers.filter((r) => r.userKey === SUB).map((r) => [r.projectId, r.role]),
    ).toEqual([
      ['p-b1', ProjectRole.PROJECT_MANAGER],
      ['p-c1', ProjectRole.PROJECT_VIEWER],
    ]);
  });

  it('(d) a user with no memberships still has the invitations they created / accepted re-keyed', async () => {
    const t = build({
      invitations: [
        { id: 'inv-1', workspaceId: A, createdByKey: 'local-pat', acceptedByKey: null },
        { id: 'inv-2', workspaceId: B, createdByKey: 'kc-other', acceptedByKey: 'local-pat' },
        { id: 'inv-3', workspaceId: B, createdByKey: 'kc-other', acceptedByKey: 'kc-third' },
      ],
    });
    const linked = await t.signIn();
    expect(linked.keycloakId).toBe(SUB);
    expect(t.store.invitations.map((r) => [r.createdByKey, r.acceptedByKey])).toEqual([
      [SUB, null],
      ['kc-other', SUB],
      ['kc-other', 'kc-third'],
    ]);
    // Attribution only, no RLS on that table: no workspace GUC, no audit row.
    expect(t.store.memberships).toHaveLength(0);
    expect(t.store.auditLogs).toHaveLength(0);
    expect(t.prisma.gucLog).toEqual([]);
  });

  it('audit-logs the re-key per workspace with counts only, never the email', async () => {
    const t = build({
      memberships: [
        m('local-pat', A),
        m(SUB, A, WorkspaceRole.ADMIN, MembershipStatus.REVOKED),
        m('local-pat', B),
      ],
    });
    await t.signIn();
    expect(t.store.auditLogs.map((a) => [a.workspaceId, a.action, a.resource, a.userId])).toEqual([
      [A, AuditAction.UPDATE, 'membership', 'local-pat'],
      [B, AuditAction.UPDATE, 'membership', 'local-pat'],
    ]);
    const serialized = JSON.stringify(t.store.auditLogs);
    expect(serialized).not.toContain('pat@example.com');
    expect(t.store.auditLogs[0].details).toMatchObject({ memberships: 0, membershipsMerged: 1 });
    expect(t.store.auditLogs[1].details).toMatchObject({ memberships: 1, membershipsMerged: 0 });
  });

  it('a workspace held only under the sub sees no change and gets no audit row', async () => {
    const t = build({
      memberships: [m('local-pat', A), m(SUB, B, WorkspaceRole.OWNER)],
    });
    await t.signIn();
    expect(
      rowsFor(t.store, SUB)
        .map((r) => r.workspaceId)
        .sort(),
    ).toEqual([A, B]);
    expect(t.store.auditLogs.map((a) => a.workspaceId)).toEqual([A]);
  });

  it('a local user with no memberships links without touching any row', async () => {
    const t = build();
    const linked = await t.signIn();
    expect(linked.keycloakId).toBe(SUB);
    expect(t.store.memberships).toHaveLength(0);
    expect(t.store.auditLogs).toHaveLength(0);
    expect(t.prisma.gucLog).toEqual([]);
  });

  it('PO-4 / POREM-R5-2: locks the membership rows under BOTH keys FOR UPDATE before reading them and before any invitation row', async () => {
    const t = build({ memberships: [m('local-pat', A)] });
    await t.signIn();
    const lock = t.prisma.rawLog.find((entry: string) => /FROM memberships/.test(entry)) as string;
    expect(lock).toBeDefined();
    expect(lock).toMatch(/FROM memberships/);
    expect(lock).toMatch(/FOR UPDATE/);
    // Both keys are bound: the old one AND the one the rows end up under.
    expect(lock.endsWith(`|local-pat,${SUB}`)).toBe(true);
    const lockCall = t.prisma.$queryRaw.mock.calls.findIndex((call: any[]) =>
      /FROM\s+memberships/.test(call[0].join('?')),
    );
    const lockedAt = t.prisma.$queryRaw.mock.invocationCallOrder[lockCall];
    // PO-231: the sign-in's PLAN reads memberships (`userKey: { in }`, no
    // lock) to learn which workspace rows to lock; the re-key's own reads of
    // the rows it moves (one key each) all come after the membership lock.
    const rekeyReads = t.prisma.membership.findMany.mock.calls
      .map((call: any[], i: number) => ({
        call,
        at: t.prisma.membership.findMany.mock.invocationCallOrder[i],
      }))
      .filter(({ call }: any) => typeof call[0].where.userKey === 'string');
    expect(rekeyReads.length).toBeGreaterThan(0);
    for (const { at } of rekeyReads) expect(lockedAt).toBeLessThan(at);
    // Module lock order: membership rows first, invitation rows after.
    expect(lockedAt).toBeLessThan(
      t.prisma.workspaceInvitation.updateMany.mock.invocationCallOrder[0],
    );
  });

  it('PO-4: a membership left under the old key after the re-key rolls the link back', async () => {
    const t = build({ memberships: [m('local-pat', A)] });
    // The sweep finds a row that appeared under the old key after the reads.
    const real = t.prisma.membership.findFirst.getMockImplementation()!;
    t.prisma.membership.findFirst.mockImplementation(async (args: any) =>
      args.where.userKey === 'local-pat' && Object.keys(args.where).length === 1
        ? m('local-pat', 'ws-stray')
        : real(args),
    );
    await expect(t.signIn()).rejects.toThrow();
    expect(t.store.users.find((u) => u.id === 'local-pat')!.keycloakId).toBeNull();
  });
});
