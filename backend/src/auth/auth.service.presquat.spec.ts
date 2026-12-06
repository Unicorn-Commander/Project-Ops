import { requestContext } from './web-app-session';
import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { MembershipStatus, User, UserRole, WorkspaceRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { MembershipService } from '../common/workspace/membership.service';
import { withWorkspaceLockDouble } from '../test-compat/workspace-lock-double';
import { UsersService } from '../users/users.service';
import { UsersController } from '../users/users.controller';
import { OperatorUsersController } from '../users/operator-users.controller';
import { CreateUserDto } from '../users/dto/create-user.dto';

/**
 * Account pre-squatting.
 *
 * The owner of customer workspace A creates a user for an email nobody has
 * used yet (say the future owner of workspace B) and plants a local password.
 * When the real person first signs in through SSO with that verified email,
 * the sign-in LINKS the existing row to their IdP subject. Before this fix
 * the planted password survived the link and password login ignored the
 * link, so A's owner could sign in as B's owner.
 *
 * Pinned here, step by step: the workspace create route carries no password
 * and the service never stores one; the link wipes the password, retires
 * every session and token issued before it; a linked row refuses password
 * login; and an operator-created local account still signs in.
 */

const OP = 'ws-operator';
const A = 'ws-a';
const ISSUER = 'https://sso.example.com/realms/example';
const SECRET = 'presquat-spec-only';

type Row = User & { tokenVersion: number; localLoginAllowed: boolean };
type MRow = { userKey: string; workspaceId: string; role: WorkspaceRole; status: MembershipStatus };
type PatRow = { id: string; userId: string; revokedAt: Date | null };

/** Minimal in-memory Prisma: just the query shapes the two services issue. */
function fakePrisma(users: Row[], memberships: MRow[], pats: PatRow[]) {
  const byWhere = (where: any) =>
    users.find((u) => {
      if (where.id !== undefined) return u.id === where.id;
      if (where.email !== undefined) return u.email === where.email;
      if (where.keycloakId !== undefined) return u.keycloakId === where.keycloakId;
      return false;
    }) ?? null;
  const inScope = (u: Row, scope: any): boolean =>
    scope.OR.some(
      (c: any) =>
        (c.keycloakId && c.keycloakId.in.includes(u.keycloakId)) ||
        (c.id && c.id.in.includes(u.id)),
    );
  let seq = 0;
  const prisma: any = {
    user: {
      create: jest.fn(async ({ data }: any) => {
        if (users.some((u) => u.email === data.email)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row: Row = {
          id: `u-${++seq}`,
          keycloakId: null,
          password: null,
          forcePasswordChange: false,
          isActive: true,
          tokenVersion: 0,
          localLoginAllowed: false,
          ...data,
        };
        users.push(row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }: any) => byWhere(where)),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => byWhere(where)!),
      findFirst: jest.fn(async ({ where }: any) => {
        const [idCond, scope] = where.AND;
        const u = users.find((x) => x.id === idCond.id);
        return u && (scope.OR ? inScope(u, scope) : false) ? u : null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        users.filter((u) => u.email.toLowerCase() === where.email.equals),
      ),
      update: jest.fn(async ({ where, data }: any) => Object.assign(byWhere(where)!, data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = users.filter(
          (u) => u.id === where.id && (where.keycloakId === undefined || u.keycloakId === null),
        );
        for (const u of rows) {
          for (const [k, v] of Object.entries<any>(data)) {
            (u as any)[k] = v && typeof v === 'object' && 'increment' in v ? u.tokenVersion + 1 : v;
          }
        }
        return { count: rows.length };
      }),
    },
    membership: {
      findMany: jest.fn(async ({ where }: any) => {
        const is = (v: any, cond: any) =>
          cond !== null && typeof cond === 'object' && 'not' in cond ? v !== cond.not : v === cond;
        return memberships.filter(
          (m) =>
            (where.userKey === undefined ||
              (typeof where.userKey === 'object'
                ? where.userKey.in.includes(m.userKey)
                : m.userKey === where.userKey)) &&
            is(m.workspaceId, where.workspaceId) &&
            is(m.status, where.status),
        );
      }),
      findFirst: jest.fn(
        async ({ where }: any) => memberships.find((m) => m.userKey === where.userKey) ?? null,
      ),
      upsert: jest.fn(async ({ create }: any) => {
        memberships.push(create);
        return create;
      }),
    },
    personalAccessToken: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = pats.filter((p) => p.userId === where.userId && p.revokedAt === null);
        rows.forEach((p) => Object.assign(p, data));
        return { count: rows.length };
      }),
    },
    // The link re-keys invitation attribution even for a user with no
    // memberships (auth.service.rekey.spec.ts); nobody here invited anyone.
    workspaceInvitation: {
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    // The re-key locks the old-key membership rows (PO-4).
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  return prisma;
}

function build() {
  const users: Row[] = [];
  const memberships: MRow[] = [];
  const pats: PatRow[] = [];
  // PO-231: the fake has no workspace table; every planned workspace is an open row.
  const prisma = withWorkspaceLockDouble(fakePrisma(users, memberships, pats));
  const usersService = new UsersService(prisma);
  const config = new ConfigService({
    DEFAULT_WORKSPACE_ID: OP,
    JWT_SECRET: SECRET,
    KEYCLOAK_URL: 'https://sso.example.com',
    KEYCLOAK_REALM: 'example',
  });
  const jwt = new JwtService({ secret: SECRET });
  const membership = new MembershipService(prisma, config);
  jest.spyOn(membership, 'listActiveWorkspaces').mockResolvedValue([]);
  const email = { sendPasswordResetEmail: jest.fn(async () => undefined) };
  const auth = new AuthService(usersService, jwt, config, prisma, email as any, membership as any);
  jest.spyOn(auth as any, 'resolveSsoAccess').mockResolvedValue({
    allowed: true,
    role: UserRole.STAFF,
    workspaceRole: null,
    reason: 'fictional test access',
    orgId: null,
    displayNameHint: null,
  });
  const controller = new UsersController(usersService, auth, config);
  const operator = new OperatorUsersController(usersService);
  return { users, pats, prisma, auth, jwt, usersService, controller, operator };
}

const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const squat = {
  email: 'owner@b.example.com',
  username: 'owner-b',
  firstName: 'Future',
  lastName: 'Owner',
};
const hash = (pw: string) => bcrypt.hash(pw, 4);
/** Fictional admins: one owns workspace A, one acts from the operator workspace. */
const adminOfA = { id: 'admin-a', email: 'admin@a.example.com', role: UserRole.ADMIN } as User;
const operatorAdmin = { id: 'op-1', email: 'op@example.com', role: UserRole.ADMIN } as User;

describe('account pre-squatting: every step fails', () => {
  it('POST /users from a workspace carries no password (400) and the service stores none', async () => {
    const t = build();
    await expect(
      pipe.transform(
        { ...squat, password: 'Planted-Secret-1' },
        { type: 'body', metatype: CreateUserDto },
      ),
    ).rejects.toThrow(BadRequestException);

    // Even past the pipe, the service never copies a password from this DTO.
    await t.controller.create(A, { ...squat, password: 'Planted-Secret-1' } as CreateUserDto);
    const row = t.users.find((u) => u.email === squat.email)!;
    expect(row.password).toBeNull();
    expect(row.keycloakId).toBeNull();
    expect(row.role).toBe(UserRole.STAFF);
    await expect(
      t.auth.login({ email: squat.email, password: 'Planted-Secret-1' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('the SSO link wipes a planted password and retires every earlier session and token', async () => {
    const t = build();
    await t.controller.create(A, squat);
    const row = t.users[0];
    // A planted credential on the row before the real person ever signs in.
    row.password = await hash('Planted-Secret-1');
    row.forcePasswordChange = true;
    const squatterSession = await t.auth.login({
      email: squat.email,
      password: 'Planted-Secret-1',
    });
    t.pats.push({ id: 'pat-1', userId: row.id, revokedAt: null });
    expect(t.jwt.verify(squatterSession.access_token)).toMatchObject({ sub: row.id, ver: 0 });
    await expect(
      t.auth.validateJwtPayload(t.jwt.verify(squatterSession.access_token)),
    ).resolves.toBe(row);

    // The real owner of the email signs in through SSO with a verified email.
    const transactionsBefore = t.prisma.$transaction.mock.calls.length;
    const linked = await t.auth.validateKeycloakUser(
      'idp-subject-of-real-owner',
      { email: squat.email, email_verified: true },
      undefined,
      ISSUER,
    );
    expect(linked.id).toBe(row.id);
    expect(row).toMatchObject({
      keycloakId: 'idp-subject-of-real-owner',
      password: null,
      forcePasswordChange: false,
      tokenVersion: 1,
    });
    expect(t.pats[0].revokedAt).toBeInstanceOf(Date);
    // The whole link is ONE transaction (the earlier session was its own).
    expect(t.prisma.$transaction.mock.calls.length - transactionsBefore).toBe(1);

    // The planted password opens nothing.
    await expect(
      t.auth.login({ email: squat.email, password: 'Planted-Secret-1' }),
    ).rejects.toThrow(UnauthorizedException);
    // The session issued before the link is refused; a fresh one is accepted.
    await expect(
      t.auth.validateJwtPayload(t.jwt.verify(squatterSession.access_token)),
    ).rejects.toThrow('Session is no longer valid; sign in again');
    const fresh = await t.auth.generateTokenForUser(row);
    expect(t.jwt.verify(fresh.access_token)).toMatchObject({ ver: 1 });
    await expect(t.auth.validateJwtPayload(t.jwt.verify(fresh.access_token))).resolves.toBe(row);
  });

  it('a workspace admin cannot give the linked A-only member a password (409)', async () => {
    const t = build();
    await t.controller.create(A, squat);
    await t.auth.validateKeycloakUser(
      'idp-subject',
      { email: squat.email, email_verified: true },
      undefined,
      ISSUER,
    );
    const row = t.users[0];
    await expect(
      t.controller.resetPassword(A, adminOfA, row.id, { newPassword: 'Reset-Secret-1' }),
    ).rejects.toThrow(ConflictException);
    await expect(
      t.controller.toggleForcePasswordChange(A, adminOfA, row.id, { force: true }),
    ).rejects.toThrow(ConflictException);
    expect(row.password).toBeNull();
    expect(row.forcePasswordChange).toBe(false);
  });

  it('a password set on a linked row after the link still cannot log in (SSO only)', async () => {
    const t = build();
    await t.controller.create(A, squat);
    await t.auth.validateKeycloakUser(
      'idp-subject',
      { email: squat.email, email_verified: true },
      undefined,
      ISSUER,
    );
    // Say a password reaches the linked row some other way.
    t.users[0].password = await hash('Reset-Secret-1');
    // Same 401 body as a wrong password (PO157-R2-B3-2b).
    await expect(t.auth.login({ email: squat.email, password: 'Reset-Secret-1' })).rejects.toThrow(
      'Invalid credentials',
    );
  });

  it('a token minted before the ver claim existed is still accepted for an unlinked row', async () => {
    const t = build();
    await t.controller.create(A, squat);
    const row = t.users[0];
    await expect(t.auth.validateJwtPayload({ sub: row.id, email: row.email })).resolves.toBe(row);
  });
});

describe('operator-created local accounts', () => {
  it('sign in with their password, unlinked or pre-linked', async () => {
    const t = build();
    await t.operator.create(OP, {
      email: 'local@example.com',
      username: 'local',
      firstName: 'Local',
      lastName: 'Account',
      password: 'Operator-Set-Secret-1',
    });
    await t.operator.create(OP, {
      email: 'prelinked@example.com',
      username: 'prelinked',
      firstName: 'Pre',
      lastName: 'Linked',
      keycloakId: 'idp-subject-prelinked',
      password: 'Operator-Set-Secret-2',
    });
    expect(t.users.map((u) => u.localLoginAllowed)).toEqual([true, true]);
    const local = await t.auth.login({
      email: 'local@example.com',
      password: 'Operator-Set-Secret-1',
    });
    expect(t.jwt.verify(local.access_token)).toMatchObject({ ver: 0 });
    await expect(
      t.auth.login({ email: 'prelinked@example.com', password: 'Operator-Set-Secret-2' }),
    ).resolves.toMatchObject({ user: { email: 'prelinked@example.com' } });
  });

  it('lose password login when the SSO link binds them; the operator may hand it back', async () => {
    const t = build();
    await t.operator.create(OP, {
      email: 'local@example.com',
      username: 'local',
      firstName: 'Local',
      lastName: 'Account',
      password: 'Operator-Set-Secret-1',
    });
    const row = t.users[0];
    expect(row.localLoginAllowed).toBe(true);
    await t.auth.login({ email: 'local@example.com', password: 'Operator-Set-Secret-1' });

    // The person signs in through SSO with the same verified email: the link
    // clears the password AND the local-login flag.
    await t.auth.validateKeycloakUser(
      'idp-subject-local',
      { email: 'local@example.com', email_verified: true },
      undefined,
      ISSUER,
    );
    expect(row).toMatchObject({
      keycloakId: 'idp-subject-local',
      password: null,
      localLoginAllowed: false,
      tokenVersion: 1,
    });
    await expect(
      t.auth.login({ email: 'local@example.com', password: 'Operator-Set-Secret-1' }),
    ).rejects.toThrow(UnauthorizedException);

    // Only the operator can hand password login back: flag, then password.
    await t.operator.update(row.id, { localLoginAllowed: true });
    await t.controller.resetPassword(OP, operatorAdmin, row.id, {
      newPassword: 'Operator-Set-Secret-2',
      forceChange: false,
    });
    await expect(
      t.auth.login({ email: 'local@example.com', password: 'Operator-Set-Secret-2' }),
    ).resolves.toMatchObject({ user: { email: 'local@example.com' } });
  });

  it("the flag is the operator's to set; an operator create without a password leaves it off", async () => {
    const t = build();
    await t.operator.create(OP, {
      email: 'sso@example.com',
      username: 'sso',
      firstName: 'S',
      lastName: 'O',
      keycloakId: 'idp-subject-sso',
    });
    expect(t.users[0].localLoginAllowed).toBe(false);
    await t.operator.update(t.users[0].id, { localLoginAllowed: true });
    expect(t.users[0].localLoginAllowed).toBe(true);
  });
});

// Service fixtures here run as an authenticated web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
