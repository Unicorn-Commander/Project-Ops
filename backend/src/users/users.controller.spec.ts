import { requestContext } from '../auth/web-app-session';
import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, UserRole, WorkspaceRole } from '@prisma/client';
import { UsersController } from './users.controller';
import { OperatorUsersController } from './operator-users.controller';
import { UsersService } from './users.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { OperatorUpdateUserDto } from './dto/operator-update-user.dto';
import { InstanceOperatorGuard } from '../common/guards/instance-operator.guard';

/**
 * Shared-identity write boundary on the users surface.
 *
 * Every Ops-Center org OWNER is a GLOBAL UserRole.ADMIN after JIT sign-in, and
 * the `users` row is shared by every workspace a person belongs to. Pinned
 * here: the owner of customer workspace A can change display fields of a
 * member who belongs ONLY to A, and nothing at all (409, row untouched) on a
 * member who is also in workspace B or is an instance operator; identity /
 * credential / role fields are not accepted by the workspace route at all
 * (400); the operator workspace keeps global edits via OperatorUsersController.
 */

const OP = 'ws-operator';
const A = 'ws-a';
const B = 'ws-b';

type MRow = {
  userKey: string;
  workspaceId: string;
  role: WorkspaceRole;
  status: MembershipStatus;
  isDefault?: boolean;
  revokedAt?: Date | null;
};

function user(id: string, extra: Partial<User> = {}): User {
  return {
    id,
    email: `${id}@example.com`,
    username: id,
    firstName: 'First',
    lastName: 'Last',
    role: UserRole.ADMIN,
    keycloakId: `kc-${id}`,
    isActive: true,
    password: 'hash',
    forcePasswordChange: false,
    ...extra,
  } as User;
}

/** Rows that a real user delete CASCADES to (audit, notifications, saved
 * views), keyed by userId across every workspace. PO-EXP-2: the fake models
 * the cascade so a test can prove the refused delete left B's rows intact. */
type CascadeStores = {
  auditLogs: any[];
  notifications: any[];
  savedViews: any[];
};

/** Minimal in-memory Prisma: just the query shapes UsersService issues. */
function fakePrisma(
  users: User[],
  memberships: MRow[],
  invitations: any[] = [],
  cascade: CascadeStores = { auditLogs: [], notifications: [], savedViews: [] },
) {
  const matchIn = (v: string | null, cond: any) =>
    cond?.in ? cond.in.includes(v) : cond === undefined ? true : v === cond;
  const userMatches = (u: User, w: any): boolean => {
    if (!w) return true;
    if (w.AND) return w.AND.every((c: any) => userMatches(u, c));
    if (w.OR) return w.OR.some((c: any) => userMatches(u, c));
    if (w.id !== undefined && !matchIn(u.id, w.id)) return false;
    if (w.keycloakId !== undefined && !matchIn(u.keycloakId, w.keycloakId)) return false;
    if (w.isActive !== undefined && u.isActive !== w.isActive) return false;
    return true;
  };
  const mMatches = (m: MRow, w: any): boolean => {
    if (w.userKey !== undefined && m.userKey !== w.userKey) return false;
    if (w.workspaceId !== undefined) {
      if (typeof w.workspaceId === 'object') {
        if (w.workspaceId.not !== undefined && m.workspaceId === w.workspaceId.not) return false;
      } else if (m.workspaceId !== w.workspaceId) return false;
    }
    if (w.status !== undefined) {
      if (typeof w.status === 'object') {
        if (w.status.not !== undefined && m.status === w.status.not) return false;
      } else if (m.status !== w.status) return false;
    }
    if (w.role !== undefined && m.role !== w.role) return false;
    return true;
  };
  const prisma = {
    user: {
      findFirst: jest.fn(
        async ({ where }: any) => users.find((u) => userMatches(u, where)) ?? null,
      ),
      findUnique: jest.fn(async ({ where }: any) => users.find((u) => u.id === where.id) ?? null),
      count: jest.fn(async ({ where }: any) => users.filter((u) => userMatches(u, where)).length),
      update: jest.fn(async ({ where, data }: any) => {
        const u = users.find((x) => x.id === where.id);
        if (!u) throw new NotFoundException();
        Object.assign(u, data);
        return u;
      }),
      delete: jest.fn(async ({ where }: any) => {
        const i = users.findIndex((x) => x.id === where.id);
        if (i < 0) throw new NotFoundException();
        // PO-EXP-2: mimic the FK cascade a real delete performs in EVERY
        // workspace, so a test can assert the refused delete kept them.
        for (const rows of Object.values(cascade)) {
          for (let j = rows.length - 1; j >= 0; j--) {
            if (rows[j].userId === where.id) rows.splice(j, 1);
          }
        }
        return users.splice(i, 1)[0];
      }),
      create: jest.fn(async ({ data }: any) => {
        const u = user(data.username, { ...data, keycloakId: data.keycloakId ?? null });
        users.push(u);
        return u;
      }),
    },
    membership: {
      findMany: jest.fn(async ({ where }: any) => memberships.filter((m) => mMatches(m, where))),
      findUnique: jest.fn(
        async ({ where }: any) =>
          memberships.find(
            (m) =>
              m.userKey === where.userKey_workspaceId.userKey &&
              m.workspaceId === where.userKey_workspaceId.workspaceId,
          ) ?? null,
      ),
      count: jest.fn(
        async ({ where }: any) => memberships.filter((m) => mMatches(m, where)).length,
      ),
      deleteMany: jest.fn(async ({ where }: any) => {
        const before = memberships.length;
        for (let i = memberships.length - 1; i >= 0; i--) {
          if (mMatches(memberships[i], where)) memberships.splice(i, 1);
        }
        return { count: before - memberships.length };
      }),
      // PO-REMOVE-2C: removeInWorkspace tombstones (REVOKED) instead of delete.
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const m of memberships) {
          if (mMatches(m, where)) {
            Object.assign(m, data);
            count += 1;
          }
        }
        return { count };
      }),
      upsert: jest.fn(async ({ create }: any) => {
        memberships.push(create);
        return create;
      }),
    },
    // PO-REMOVE-2B/2C: removal revokes the removed person's pending invitations.
    workspaceInvitation: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const inv of invitations) {
          if (
            inv.workspaceId === where.workspaceId &&
            inv.email === where.email &&
            (where.status === undefined || inv.status === where.status)
          ) {
            Object.assign(inv, data);
            count += 1;
          }
        }
        return { count };
      }),
    },
    // The last-owner paths run inside one transaction behind a row lock.
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
    $queryRaw: jest.fn(async () => []),
    // POREM-R3-1/R4-1/R4-2: removeInWorkspace tombstones with a raw UPDATE that
    // stamps revokedAt with the UTC database clock and moves the fence FORWARD
    // (no status filter, GREATEST). The fake reads the statement SHAPE so a
    // stamp/fence test fails if the production SQL drops the stamp, the
    // GREATEST, or re-adds the status filter (POREM-R4-7).
    $executeRaw: jest.fn(async (strings: any, ...values: any[]) => {
      const sql = String.raw({ raw: strings });
      if (!sql.includes('UPDATE memberships') || !sql.includes("'REVOKED'")) return 0;
      const stamps = /"revokedAt"\s*=/.test(sql);
      const usesGreatest = /GREATEST\s*\(/i.test(sql);
      const skipsRevoked = /status\s*<>\s*'REVOKED'/i.test(sql);
      const [userKey, workspaceId] = values;
      const now = new Date();
      let count = 0;
      for (const row of memberships) {
        if (row.userKey !== userKey || row.workspaceId !== workspaceId) continue;
        if (skipsRevoked && row.status === MembershipStatus.REVOKED) continue;
        row.status = MembershipStatus.REVOKED;
        row.isDefault = false;
        if (stamps) {
          row.revokedAt =
            usesGreatest && row.revokedAt && (row.revokedAt as Date) > now
              ? (row.revokedAt as Date)
              : now;
        }
        count += 1;
      }
      return count;
    }),
    // findPublicOne reads inside the workspace GUC transaction.
    withWorkspace: jest.fn(async (_ws: string, _uid: string | null, fn: any) => fn(prisma)),
  };
  return prisma;
}

function m(userKey: string, workspaceId: string, role: WorkspaceRole = WorkspaceRole.MEMBER): MRow {
  return { userKey, workspaceId, role, status: MembershipStatus.ACTIVE };
}

function build() {
  // Fictional people. ownerA owns A; alice is A-only (SSO-linked); bob is
  // A-only with no IdP subject (a local account); shared is in A and B; oper
  // is an operator who was invited into A; opOnly lives in OP only.
  const users = [
    user('ownerA'),
    user('alice'),
    user('bob', { keycloakId: null }),
    user('shared'),
    user('oper'),
    user('opOnly'),
  ];
  const memberships = [
    m('kc-ownerA', A, WorkspaceRole.OWNER),
    m('kc-alice', A),
    m('bob', A),
    m('kc-shared', A),
    m('kc-shared', B),
    m('kc-oper', A, WorkspaceRole.MEMBER),
    m('kc-oper', OP, WorkspaceRole.OWNER),
    m('kc-opOnly', OP),
  ];
  const invitations: any[] = [];
  const cascade: CascadeStores = { auditLogs: [], notifications: [], savedViews: [] };
  const prisma = fakePrisma(users, memberships, invitations, cascade);
  const service = new UsersService(prisma as any);
  const authService = {
    resetUserPassword: jest.fn(async () => ({ message: 'ok' })),
    toggleForcePasswordChange: jest.fn(async () => ({ message: 'ok' })),
  };
  const config = new ConfigService({ DEFAULT_WORKSPACE_ID: OP });
  const controller = new UsersController(service, authService as any, config);
  const operator = new OperatorUsersController(service);
  const byId = (id: string) => users.find((u) => u.id === id);
  return {
    users,
    memberships,
    invitations,
    cascade,
    prisma,
    service,
    controller,
    operator,
    authService,
    byId,
  };
}

const ownerA = user('ownerA');
const operAsCaller = user('oper');

/** Same options as main.ts: unknown keys are a 400, not silently dropped. */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const validate = (metatype: any, body: any) => pipe.transform(body, { type: 'body', metatype });

describe('PATCH /users/:id body allow-list (UpdateUserProfileDto)', () => {
  it.each([
    ['email', 'evil@example.com'],
    ['username', 'evil'],
    ['password', 'Hunter2Hunter2'],
    ['keycloakId', 'kc-attacker'],
    ['role', UserRole.STAFF],
    ['isActive', false],
    ['forcePasswordChange', true],
  ])('rejects %s with 400 before the handler runs', async (key, value) => {
    await expect(validate(UpdateUserProfileDto, { firstName: 'X', [key]: value })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('accepts firstName / lastName', async () => {
    await expect(
      validate(UpdateUserProfileDto, { firstName: 'Ada', lastName: 'L' }),
    ).resolves.toEqual({ firstName: 'Ada', lastName: 'L' });
  });
});

describe('POST /users body allow-list (CreateUserDto)', () => {
  const base = { email: 'new@example.com', username: 'newbie', firstName: 'N', lastName: 'B' };

  it.each([
    ['role', UserRole.ADMIN],
    ['keycloakId', 'kc-attacker'],
    ['isActive', false],
    ['password', 'Planted-Secret-1'],
  ])('a workspace admin cannot send %s (400)', async (key, value) => {
    await expect(validate(CreateUserDto, { ...base, [key]: value })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('a workspace create stores no password even if one reaches the service', async () => {
    const t = build();
    await t.controller.create(A, { ...base, password: 'Planted-Secret-1' } as CreateUserDto);
    const written = t.prisma.user.create.mock.calls[0][0].data;
    expect(written).not.toHaveProperty('password');
    expect(written).not.toHaveProperty('localLoginAllowed');
    expect(written.role).toBe(UserRole.STAFF);
  });

  it('operator update DTO never carries password / keycloakId / forcePasswordChange', async () => {
    for (const body of [
      { password: 'Hunter2Hunter2' },
      { keycloakId: 'kc-x' },
      { forcePasswordChange: true },
    ]) {
      await expect(validate(OperatorUpdateUserDto, body)).rejects.toThrow(BadRequestException);
    }
  });
});

describe('UsersController: owner of workspace A', () => {
  it('cannot rename a member shared with workspace B (409, row untouched)', async () => {
    const t = build();
    await expect(t.controller.update(A, ownerA, 'shared', { firstName: 'Pwned' })).rejects.toThrow(
      ConflictException,
    );
    expect(t.prisma.user.update).not.toHaveBeenCalled();
    expect(t.byId('shared')!.firstName).toBe('First');
  });

  it('cannot touch an instance operator who was invited into A (409)', async () => {
    const t = build();
    await expect(t.controller.update(A, ownerA, 'oper', { lastName: 'X' })).rejects.toThrow(
      ConflictException,
    );
    await expect(t.controller.deactivate(A, 'oper')).rejects.toThrow(ConflictException);
    await expect(t.controller.remove(A, 'oper')).rejects.toThrow(ConflictException);
    await expect(
      t.controller.resetPassword(A, ownerA, 'oper', { newPassword: 'Hunter2Hunter2' }),
    ).rejects.toThrow(ConflictException);
    await expect(
      t.controller.toggleForcePasswordChange(A, ownerA, 'oper', { force: true }),
    ).rejects.toThrow(ConflictException);
    expect(t.prisma.user.update).not.toHaveBeenCalled();
    expect(t.prisma.user.delete).not.toHaveBeenCalled();
    expect(t.authService.resetUserPassword).not.toHaveBeenCalled();
    expect(t.authService.toggleForcePasswordChange).not.toHaveBeenCalled();
  });

  it('cannot deactivate, activate, delete or reset the password of a shared member (409)', async () => {
    const t = build();
    await expect(t.controller.deactivate(A, 'shared')).rejects.toThrow(ConflictException);
    await expect(t.controller.activate(A, 'shared')).rejects.toThrow(ConflictException);
    await expect(t.controller.remove(A, 'shared')).rejects.toThrow(ConflictException);
    await expect(
      t.controller.resetPassword(A, ownerA, 'shared', { newPassword: 'Hunter2Hunter2' }),
    ).rejects.toThrow(ConflictException);
    expect(t.byId('shared')!.isActive).toBe(true);
    expect(t.byId('shared')).toBeDefined();
    expect(t.memberships.filter((x) => x.userKey === 'kc-shared')).toHaveLength(2);
    expect(t.authService.resetUserPassword).not.toHaveBeenCalled();
  });

  it('cannot give an SSO-linked A-only member a password or a force-change flag (409)', async () => {
    const t = build();
    await expect(
      t.controller.resetPassword(A, ownerA, 'alice', { newPassword: 'Hunter2Hunter2' }),
    ).rejects.toThrow(ConflictException);
    await expect(
      t.controller.toggleForcePasswordChange(A, ownerA, 'alice', { force: true }),
    ).rejects.toThrow(ConflictException);
    expect(t.authService.resetUserPassword).not.toHaveBeenCalled();
    expect(t.authService.toggleForcePasswordChange).not.toHaveBeenCalled();
  });

  it('can reset the password of an unlinked A-only member', async () => {
    const t = build();
    await t.controller.resetPassword(A, ownerA, 'bob', { newPassword: 'Hunter2Hunter2' });
    expect(t.authService.resetUserPassword).toHaveBeenCalledWith(
      ownerA,
      'bob',
      'Hunter2Hunter2',
      true,
    );
    await t.controller.toggleForcePasswordChange(A, ownerA, 'bob', { force: true });
    expect(t.authService.toggleForcePasswordChange).toHaveBeenCalledWith(ownerA, 'bob', true);
  });

  it('the operator workspace can still reset the password of an SSO-linked member', async () => {
    const t = build();
    await t.controller.resetPassword(OP, operAsCaller, 'opOnly', {
      newPassword: 'Hunter2Hunter2',
      forceChange: false,
    });
    expect(t.authService.resetUserPassword).toHaveBeenCalledWith(
      operAsCaller,
      'opOnly',
      'Hunter2Hunter2',
      false,
    );
  });

  it('a SUSPENDED membership elsewhere still counts as shared', async () => {
    const t = build();
    t.memberships.find((x) => x.userKey === 'kc-shared' && x.workspaceId === B)!.status =
      MembershipStatus.SUSPENDED;
    await expect(t.controller.deactivate(A, 'shared')).rejects.toThrow(ConflictException);
  });

  it('a REVOKED membership elsewhere does not block', async () => {
    const t = build();
    t.memberships.find((x) => x.userKey === 'kc-shared' && x.workspaceId === B)!.status =
      MembershipStatus.REVOKED;
    await t.controller.deactivate(A, 'shared');
    expect(t.byId('shared')!.isActive).toBe(false);
  });

  it('can still rename an A-only member, and only the display fields are written', async () => {
    const t = build();
    const res = await t.controller.update(A, ownerA, 'alice', {
      firstName: 'Alice',
      lastName: 'Q',
    });
    expect(t.prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'alice' },
      data: { firstName: 'Alice', lastName: 'Q' },
    });
    expect(res).toMatchObject({ id: 'alice', firstName: 'Alice', lastName: 'Q' });
    expect(res).not.toHaveProperty('password');
    expect(res).not.toHaveProperty('keycloakId');
  });

  it('writes no identity field even if a stray key reaches the service', async () => {
    const t = build();
    await t.service.updateProfile('alice', {
      firstName: 'Z',
      email: 'evil@example.com',
      role: UserRole.STAFF,
      keycloakId: 'kc-attacker',
    } as any);
    expect(t.prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'alice' },
      data: { firstName: 'Z' },
    });
    expect(t.byId('alice')!.email).toBe('alice@example.com');
  });

  it('can deactivate and delete an A-only member', async () => {
    const t = build();
    await t.controller.deactivate(A, 'alice');
    expect(t.byId('alice')!.isActive).toBe(false);
    await t.controller.activate(A, 'alice');
    expect(t.byId('alice')!.isActive).toBe(true);
    await t.controller.remove(A, 'alice');
    expect(t.byId('alice')).toBeUndefined();
    // PO-REMOVE-2C: the user row is gone but the membership is a REVOKED
    // tombstone (keyed by keycloakId, which survives the delete), so a later
    // entitled sign-in cannot silently re-grant access.
    const aliceRow = t.memberships.find((x) => x.userKey === 'kc-alice');
    expect(aliceRow).toBeDefined();
    expect(aliceRow!.status).toBe(MembershipStatus.REVOKED);
    // POREM-R3-1: the tombstone carries the moment it was revoked, so nothing
    // issued before that moment can bring the row back.
    expect(aliceRow!.revokedAt).toBeInstanceOf(Date);
  });

  it('deleting an A-only member revokes their pending invitation for the workspace', async () => {
    const t = build();
    t.invitations.push({
      id: 'inv-alice',
      workspaceId: A,
      email: 'alice@example.com',
      status: 'pending',
    });
    await t.controller.remove(A, 'alice');
    expect(t.invitations.find((i) => i.id === 'inv-alice')!.status).toBe('revoked');
  });

  it('can rename themselves even though they are shared elsewhere', async () => {
    const t = build();
    t.memberships.push(m('kc-ownerA', B, WorkspaceRole.OWNER));
    await t.controller.update(A, ownerA, 'ownerA', { firstName: 'Own' });
    expect(t.byId('ownerA')!.firstName).toBe('Own');
  });

  it('never removes the last OWNER of the workspace (400)', async () => {
    const t = build();
    await expect(t.controller.deactivate(A, 'ownerA')).rejects.toThrow(BadRequestException);
    await expect(t.controller.remove(A, 'ownerA')).rejects.toThrow(BadRequestException);
    expect(t.byId('ownerA')!.isActive).toBe(true);
    // A second active owner lifts the guard.
    t.memberships.find((x) => x.userKey === 'kc-alice' && x.workspaceId === A)!.role =
      WorkspaceRole.OWNER;
    await t.controller.deactivate(A, 'ownerA');
    expect(t.byId('ownerA')!.isActive).toBe(false);
  });

  it('two owners cannot deactivate each other in turn: the second is refused', async () => {
    const t = build();
    t.memberships.find((x) => x.userKey === 'kc-alice' && x.workspaceId === A)!.role =
      WorkspaceRole.OWNER;
    await t.controller.deactivate(A, 'ownerA');
    expect(t.byId('ownerA')!.isActive).toBe(false);
    // ownerA's membership is still ACTIVE OWNER, but their user row is not
    // usable, so alice is now the last owner.
    await expect(t.controller.deactivate(A, 'alice')).rejects.toThrow(BadRequestException);
    await expect(t.controller.remove(A, 'alice')).rejects.toThrow(BadRequestException);
    expect(t.byId('alice')!.isActive).toBe(true);
    expect(t.byId('alice')).toBeDefined();
    // Check and write share one transaction behind the owner-row lock.
    expect(t.prisma.$transaction).toHaveBeenCalled();
    expect(t.prisma.$queryRaw).toHaveBeenCalled();
    // Reactivating ownerA makes alice removable again.
    await t.controller.activate(A, 'ownerA');
    await t.controller.deactivate(A, 'alice');
    expect(t.byId('alice')!.isActive).toBe(false);
  });

  it('an owner with a local id (no keycloakId) counts as usable', async () => {
    const t = build();
    t.users.push(user('local', { keycloakId: null }));
    t.memberships.push(m('local', A, WorkspaceRole.OWNER));
    await t.controller.deactivate(A, 'ownerA');
    expect(t.byId('ownerA')!.isActive).toBe(false);
    await expect(t.controller.deactivate(A, 'local')).rejects.toThrow(BadRequestException);
  });

  it('gets 404 (not 409) for a user who is not in A at all', async () => {
    const t = build();
    await expect(t.controller.update(A, ownerA, 'opOnly', { firstName: 'X' })).rejects.toThrow(
      NotFoundException,
    );
    await expect(t.controller.remove(A, 'opOnly')).rejects.toThrow(NotFoundException);
  });

  it('POST /users always creates STAFF; a smuggled role is ignored', async () => {
    const t = build();
    const created = await t.controller.create(A, {
      email: 'new@example.com',
      username: 'newbie',
      firstName: 'N',
      lastName: 'B',
      role: UserRole.ADMIN,
      keycloakId: 'kc-attacker',
      isActive: false,
    } as any);
    expect(created.role).toBe(UserRole.STAFF);
    expect(t.prisma.user.create.mock.calls[0][0].data).toEqual({
      email: 'new@example.com',
      username: 'newbie',
      firstName: 'N',
      lastName: 'B',
      password: undefined,
      role: UserRole.STAFF,
    });
    expect(t.memberships).toContainEqual(
      expect.objectContaining({ userKey: 'newbie', workspaceId: A, role: WorkspaceRole.MEMBER }),
    );
  });
});

describe('GET /users/:id (findPublicOne): users has no RLS, membership is the boundary', () => {
  const asAdmin = (u: User) => Object.assign({ ...u }, { __effectiveRole: UserRole.ADMIN });
  const asStaff = (u: User) =>
    Object.assign({ ...u }, { role: UserRole.STAFF, __effectiveRole: UserRole.STAFF });

  it('an admin of A cannot read a user who is not in A (404, not an oracle)', async () => {
    const t = build();
    t.users.push(user('bOnly'));
    t.memberships.push(m('kc-bOnly', B));
    await expect(t.controller.findOne('bOnly', asAdmin(ownerA), A)).rejects.toThrow(
      NotFoundException,
    );
    await expect(t.controller.findOne('opOnly', asAdmin(ownerA), A)).rejects.toThrow(
      NotFoundException,
    );
    await expect(t.controller.findOne('no-such-user', asAdmin(ownerA), A)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('an admin of A reads members of A, including suspended or deactivated ones', async () => {
    const t = build();
    t.byId('alice')!.isActive = false;
    t.memberships.find((x) => x.userKey === 'kc-shared' && x.workspaceId === A)!.status =
      MembershipStatus.SUSPENDED;
    await expect(t.controller.findOne('alice', asAdmin(ownerA), A)).resolves.toMatchObject({
      id: 'alice',
    });
    await expect(t.controller.findOne('shared', asAdmin(ownerA), A)).resolves.toMatchObject({
      id: 'shared',
    });
    // A REVOKED membership is no membership.
    t.memberships.find((x) => x.userKey === 'kc-alice')!.status = MembershipStatus.REVOKED;
    await expect(t.controller.findOne('alice', asAdmin(ownerA), A)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('a non-admin member sees only active co-members, and always themselves', async () => {
    const t = build();
    const alice = asStaff(t.byId('alice')!);
    await expect(t.controller.findOne('shared', alice, A)).resolves.toMatchObject({ id: 'shared' });
    t.byId('shared')!.isActive = false;
    await expect(t.controller.findOne('shared', alice, A)).rejects.toThrow(NotFoundException);
    await expect(t.controller.findOne('alice', alice, A)).resolves.toMatchObject({ id: 'alice' });
  });

  it('a portal CLIENT reads only themselves, never staff or other customers', async () => {
    const t = build();
    const client = Object.assign({ ...t.byId('alice')! }, { role: UserRole.CLIENT });
    await expect(t.controller.findOne('shared', client, A)).rejects.toThrow(NotFoundException);
    await expect(t.controller.findOne('ownerA', client, A)).rejects.toThrow(NotFoundException);
    await expect(t.controller.findOne('alice', client, A)).resolves.toMatchObject({ id: 'alice' });
  });

  it('only the operator workspace looks up globally', async () => {
    const t = build();
    t.users.push(user('bOnly'));
    t.memberships.push(m('kc-bOnly', B));
    await expect(t.controller.findOne('bOnly', asAdmin(operAsCaller), OP)).resolves.toMatchObject({
      id: 'bOnly',
    });
    // The same operator acting inside customer workspace A is bound by A.
    await expect(t.controller.findOne('bOnly', asAdmin(operAsCaller), A)).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('instance operator', () => {
  it('OperatorUsersController is fenced by InstanceOperatorGuard; UsersController is not', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, OperatorUsersController)).toContain(
      InstanceOperatorGuard,
    );
    expect(Reflect.getMetadata(GUARDS_METADATA, UsersController)).not.toContain(
      InstanceOperatorGuard,
    );
  });

  it('can edit global account fields of any user, including a customer-only one', async () => {
    const t = build();
    const res = await t.operator.update('shared', {
      email: 'renamed@example.com',
      role: UserRole.STAFF,
      isActive: false,
    });
    expect(t.byId('shared')).toMatchObject({
      email: 'renamed@example.com',
      role: UserRole.STAFF,
      isActive: false,
    });
    expect(res).not.toHaveProperty('keycloakId');
  });

  it('can mint a global ADMIN', async () => {
    const t = build();
    const created = await t.operator.create(OP, {
      email: 'root@example.com',
      username: 'root',
      firstName: 'R',
      lastName: 'T',
      role: UserRole.ADMIN,
    });
    expect(created.role).toBe(UserRole.ADMIN);
  });

  it('from the operator workspace, workspace routes work on shared members too', async () => {
    const t = build();
    await t.controller.update(OP, operAsCaller, 'opOnly', { firstName: 'O' });
    t.memberships.push(m('kc-opOnly', B));
    await t.controller.deactivate(OP, 'opOnly');
    expect(t.byId('opOnly')).toMatchObject({ firstName: 'O', isActive: false });
  });
});

describe('DELETE /users/:id (PO-EXP-2): a hard delete refuses users who belong elsewhere too', () => {
  it('an operator-workspace admin gets 409 for a user who is also a member of B, and B keeps their rows', async () => {
    const t = build();
    // shared is in A and B; make them a member of the operator workspace too,
    // so writeTarget (membership-only from OP) lets the request through and
    // only the delete guard can stop it.
    t.memberships.push(m('kc-shared', OP));
    // B's data that a real user delete would cascade away.
    t.cascade.auditLogs.push({ id: 'al-1', userId: 'shared', workspaceId: B });
    t.cascade.notifications.push({ id: 'n-1', userId: 'shared', workspaceId: B });
    t.cascade.savedViews.push({ id: 'sv-1', userId: 'shared', workspaceId: B });
    await expect(t.controller.remove(OP, 'shared')).rejects.toBeInstanceOf(ConflictException);
    // Nothing was written: user row, memberships and B's cascading rows.
    expect(t.byId('shared')).toBeDefined();
    expect(t.memberships.filter((x) => x.userKey === 'kc-shared')).toHaveLength(3);
    expect(t.cascade.auditLogs).toHaveLength(1);
    expect(t.cascade.notifications).toHaveLength(1);
    expect(t.cascade.savedViews).toHaveLength(1);
    expect(t.prisma.user.delete).not.toHaveBeenCalled();
  });

  it('a SUSPENDED membership in B still blocks the operator-workspace delete', async () => {
    const t = build();
    t.memberships.push(m('kc-shared', OP));
    t.memberships.find((x) => x.userKey === 'kc-shared' && x.workspaceId === B)!.status =
      MembershipStatus.SUSPENDED;
    await expect(t.controller.remove(OP, 'shared')).rejects.toBeInstanceOf(ConflictException);
    expect(t.byId('shared')).toBeDefined();
  });

  it('a REVOKED membership in B does not block the operator-workspace delete', async () => {
    const t = build();
    t.memberships.push(m('kc-shared', OP));
    t.memberships.find((x) => x.userKey === 'kc-shared' && x.workspaceId === B)!.status =
      MembershipStatus.REVOKED;
    t.memberships.find((x) => x.userKey === 'kc-shared' && x.workspaceId === A)!.status =
      MembershipStatus.REVOKED;
    await t.controller.remove(OP, 'shared');
    expect(t.byId('shared')).toBeUndefined();
  });

  it('deleting a user who belongs only to this workspace still works', async () => {
    const t = build();
    // opOnly holds an OP membership and nothing else.
    await t.controller.remove(OP, 'opOnly');
    expect(t.byId('opOnly')).toBeUndefined();
    // And from a customer workspace (A-only alice), the existing path works.
    await t.controller.remove(A, 'alice');
    expect(t.byId('alice')).toBeUndefined();
  });
});

// Existing service cases exercise an authenticated Project-Ops web session.
beforeEach(() =>
  jest.spyOn(requestContext, 'getStore').mockReturnValue({ request: { callerClass: 'H1' } as any }),
);
afterEach(() => jest.restoreAllMocks());
